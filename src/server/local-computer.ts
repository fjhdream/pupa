import { randomBytes } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { MachineId, newId, UserId } from "../../packages/contract/src/ids.ts";
import { MachineToken } from "../../packages/contract/src/machine-api.ts";
import type { User } from "../../packages/contract/src/web-api.ts";
import type { Logger } from "../runtime/log.ts";
import { hashToken, newToken } from "./auth.ts";
import type { SessionKey } from "./sessions.ts";
import type { MachineRecord, Store } from "./store.ts";

const CredentialFile = z.object({
	userId: UserId,
	machineId: MachineId,
	token: MachineToken,
	revoked: z.boolean(),
});

type DesktopMachineCredential = z.infer<typeof CredentialFile>;

type ReadCredential =
	| { kind: "missing" }
	| { kind: "present"; credential: DesktopMachineCredential }
	| { kind: "unreadable" };

type MachineStore = Pick<Store, "insertMachine" | "revokeMachine">;

const tokenText = /\bpmt_[A-Za-z0-9_-]{43}\b/g;

const loggedError = (error: unknown) => {
	if (!(error instanceof Error)) return { name: "Error", message: "unknown" };
	return {
		name: error.name,
		message: error.message.replace(tokenText, "pmt_…"),
	};
};

type DesktopLink =
	| { status: "stopped" }
	| { status: "starting"; userId: UserId; generation: number }
	| {
			status: "live";
			userId: UserId;
			machineId: MachineId;
			generation: number;
			abort: AbortController;
	  }
	| { status: "revoked"; userId: UserId; machineId: MachineId };

// Connects this computer as a machine and resolves when the connection ends:
// stopped by the signal, or ended by the server because the token was
// revoked or another program took it over. The desktop host passes the
// machine program's linkLocalMachine.
export type LocalMachineLink = (link: {
	serverUrl: string;
	token: MachineToken;
	workspaceDir: string;
	log: Logger;
	signal: AbortSignal;
}) => Promise<"stopped" | "token-rejected" | "replaced">;

export type LocalComputerConfig = {
	bindingDir: string;
	workspaceDir: string;
	machineName: string;
	connect: LocalMachineLink;
};

export type LocalComputer = {
	signedIn(user: User, session: SessionKey): void;
	signedOut(match?: { session: SessionKey } | { user: UserId }): void;
	keepSession(userId: UserId, session: SessionKey): void;
	reconnect(user: User): void;
	reconnectNeeded(userId: UserId): boolean;
	bind(url: string): void;
	stop(): Promise<void>;
};

export const createLocalComputer = ({
	store,
	log,
	bindingDir,
	workspaceDir,
	machineName,
	connect,
}: LocalComputerConfig & {
	store: MachineStore;
	log: Logger;
}): LocalComputer => {
	let state: DesktopLink = { status: "stopped" };
	let activated: SessionKey | undefined;
	let generation = 0;
	let epoch = 0;
	let serverUrl: string | undefined;
	let resolveUrl: (url: string) => void = () => {};
	const urlReady = new Promise<string>((resolve) => {
		resolveUrl = resolve;
	});
	let tail = Promise.resolve();
	let settling = Promise.resolve();

	const credentialPath = (userId: UserId) => join(bindingDir, `${userId}.json`);

	const readCredential = (userId: UserId): ReadCredential => {
		let text: string;
		try {
			text = readFileSync(credentialPath(userId), "utf8");
		} catch (error) {
			const code =
				error instanceof Error && "code" in error ? error.code : undefined;
			if (code === "ENOENT") return { kind: "missing" };
			log.error("desktop.credential_unreadable", { userId });
			return { kind: "unreadable" };
		}
		try {
			const parsed = CredentialFile.safeParse(JSON.parse(text));
			if (parsed.success && parsed.data.userId === userId) {
				return { kind: "present", credential: parsed.data };
			}
		} catch {}
		log.error("desktop.credential_unreadable", { userId });
		return { kind: "unreadable" };
	};

	const writeCredential = (credential: DesktopMachineCredential) => {
		mkdirSync(bindingDir, { recursive: true });
		chmodSync(bindingDir, 0o700);
		const path = credentialPath(credential.userId);
		const temporary = join(
			bindingDir,
			`.${credential.userId}.${randomBytes(8).toString("hex")}.tmp`,
		);
		try {
			writeFileSync(temporary, `${JSON.stringify(credential)}\n`, {
				mode: 0o600,
			});
			renameSync(temporary, path);
		} catch (error) {
			try {
				unlinkSync(temporary);
			} catch {}
			throw error;
		}
		chmodSync(path, 0o600);
	};

	const mint = async (user: User): Promise<DesktopMachineCredential> => {
		const token = newToken.machine();
		const machine: MachineRecord = {
			id: newId.machine(),
			ownerId: user.id,
			name: machineName,
			createdAt: new Date().toISOString(),
		};
		await store.insertMachine(machine, hashToken(token));
		const credential: DesktopMachineCredential = {
			userId: user.id,
			machineId: machine.id,
			token,
			revoked: false,
		};
		try {
			writeCredential(credential);
		} catch (error) {
			await store
				.revokeMachine(machine.id, user.id, new Date().toISOString())
				.catch((revokeError: unknown) => {
					log.error("desktop.machine_unrecorded", {
						machineId: machine.id,
						userId: user.id,
						error: loggedError(revokeError),
					});
				});
			throw error;
		}
		log.info("desktop.machine_created", {
			machineId: machine.id,
			userId: user.id,
		});
		return credential;
	};

	const current = () =>
		state.status === "live" || state.status === "revoked" ? state : undefined;

	const attach = async (user: User, session: SessionKey) => {
		const active = current();
		if (active?.userId === user.id) {
			activated = session;
			return;
		}
		if (state.status === "live") state.abort.abort();

		generation += 1;
		const turn = generation;
		state = { status: "starting", userId: user.id, generation: turn };
		activated = session;
		const read = readCredential(user.id);
		if (read.kind === "unreadable") {
			if (generation === turn) state = { status: "stopped" };
			return;
		}
		let credential = read.kind === "present" ? read.credential : undefined;
		if (credential === undefined) {
			credential = await mint(user);
			if (generation !== turn) return;
		}
		if (credential.revoked) {
			state = {
				status: "revoked",
				userId: user.id,
				machineId: credential.machineId,
			};
			return;
		}
		if (generation !== turn) return;
		startLoop(credential);
	};

	const startLoop = (credential: DesktopMachineCredential) => {
		generation += 1;
		const turn = generation;
		const abort = new AbortController();
		state = {
			status: "live",
			userId: credential.userId,
			machineId: credential.machineId,
			generation: turn,
			abort,
		};
		const done = run(credential, abort, turn);
		settling = Promise.all([settling, done]).then(
			() => undefined,
			() => undefined,
		);
	};

	const enqueue = (user: User, work: () => Promise<void> | void) => {
		const queuedAt = epoch;
		const run = tail.then(() => {
			if (epoch !== queuedAt) return;
			return work();
		});
		tail = run.then(
			() => undefined,
			(error: unknown) => {
				log.error("desktop.machine_failed", {
					userId: user.id,
					error: loggedError(error),
				});
			},
		);
	};

	const run = async (
		credential: DesktopMachineCredential,
		abort: AbortController,
		turn: number,
	) => {
		const url = serverUrl ?? (await urlReady);
		if (url === "" || abort.signal.aborted || generation !== turn) return;
		let end: Awaited<ReturnType<LocalMachineLink>>;
		try {
			mkdirSync(workspaceDir, { recursive: true });
			end = await connect({
				serverUrl: url,
				token: credential.token,
				workspaceDir,
				log,
				signal: abort.signal,
			});
		} catch (error) {
			if (generation !== turn) return;
			log.error("desktop.machine_stopped", {
				machineId: credential.machineId,
				userId: credential.userId,
				error: loggedError(error),
			});
			end = "stopped";
		}
		if (generation !== turn) return;
		if (end === "token-rejected") {
			try {
				writeCredential({ ...credential, revoked: true });
			} catch (writeError) {
				log.error("desktop.machine_revoke_unrecorded", {
					machineId: credential.machineId,
					userId: credential.userId,
					error: loggedError(writeError),
				});
				if (generation === turn && state.status === "live") {
					state = { status: "stopped" };
				}
				return;
			}
			log.info("desktop.machine_revoked", {
				machineId: credential.machineId,
				userId: credential.userId,
			});
			if (generation !== turn) return;
			state = {
				status: "revoked",
				userId: credential.userId,
				machineId: credential.machineId,
			};
			return;
		}
		if (end === "replaced") {
			log.info("desktop.machine_replaced", {
				machineId: credential.machineId,
			});
		}
		if (
			generation === turn &&
			state.status === "live" &&
			state.generation === turn
		) {
			state = { status: "stopped" };
		}
	};

	const leave = () => {
		activated = undefined;
		epoch += 1;
		generation += 1;
		if (state.status === "live") state.abort.abort();
		state = { status: "stopped" };
	};

	return {
		signedIn: (user, session) => enqueue(user, () => attach(user, session)),
		reconnectNeeded: (userId) => {
			if (state.status === "revoked" && state.userId === userId) return true;
			const read = readCredential(userId);
			return read.kind === "present" && read.credential.revoked;
		},
		reconnect: (user) => {
			enqueue(user, async () => {
				const read = readCredential(user.id);
				const remembered =
					state.status === "revoked" && state.userId === user.id;
				const fileRevoked = read.kind === "present" && read.credential.revoked;
				if (!fileRevoked && !remembered) return;
				if (state.status === "live") state.abort.abort();
				generation += 1;
				const turn = generation;
				state = { status: "starting", userId: user.id, generation: turn };
				const credential = await mint(user);
				if (generation !== turn) return;
				startLoop(credential);
			});
		},
		signedOut: (match) => {
			if (match === undefined) {
				leave();
				return;
			}
			if ("session" in match) {
				if (activated === match.session) leave();
				return;
			}
			if (state.status !== "stopped" && state.userId === match.user) leave();
		},
		keepSession: (userId, session) => {
			if (state.status === "stopped" || state.userId !== userId) return;
			activated = session;
		},
		bind: (url) => {
			if (serverUrl !== undefined) return;
			serverUrl = url;
			resolveUrl(url);
		},
		stop: async () => {
			leave();
			if (serverUrl === undefined) {
				serverUrl = "";
				resolveUrl("");
			}
			await tail;
			await settling;
		},
	};
};
