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
import type { SessionKey } from "./modules/accounts/index.ts";
import { hashToken, newToken } from "./modules/accounts/index.ts";
import type { MachineRecord, Store } from "./store.ts";

const CredentialFile = z.object({
	userId: UserId,
	machineId: MachineId,
	token: MachineToken,
	revoked: z.boolean(),
});

type Credential = z.infer<typeof CredentialFile>;

type ReadCredential =
	| { kind: "missing" }
	| { kind: "present"; credential: Credential }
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

// Connects this computer as a machine and resolves when the connection ends:
// stopped by the signal, or ended by the server because the token was
// revoked or another program took it over. The local host passes the
// machine program's linkLocalMachine.
export type LocalMachineLink = (link: {
	serverUrl: string;
	token: MachineToken;
	workspacesRoot: string;
	log: Logger;
	signal: AbortSignal;
}) => Promise<"stopped" | "token-rejected" | "replaced">;

export type LocalComputerConfig = {
	bindingDir: string;
	workspacesRoot: string;
	machineName: string;
	connect: LocalMachineLink;
	onStop?: (machineId: MachineId) => void;
};

// This computer as a machine of one person, or of whoever signs in here.
export type LocalComputer = {
	bind(url: string): void;
	reconnectNeeded(user: User): boolean;
	// Replaces the person's revoked machine with a new one. False when this
	// computer is not theirs or nothing is revoked.
	reconnect(user: User): boolean;
	stop(): Promise<void>;
};

type State =
	| { status: "idle" }
	| { status: "minting" }
	| { status: "live"; abort: AbortController; machineId: MachineId }
	| { status: "revoked" };

// This computer as the local server's only machine. It belongs to the
// server's lifetime: it connects when the server listens and stops with it.
export const createLocalComputer = ({
	store,
	log,
	owner,
	bindingDir,
	workspacesRoot,
	machineName,
	connect,
	onStop,
}: LocalComputerConfig & {
	store: MachineStore;
	log: Logger;
	owner: User;
}): LocalComputer => {
	let state: State = { status: "idle" };
	let serverUrl: string | undefined;
	let stopped = false;
	const running = new Set<Promise<void>>();
	const track = (work: Promise<void>) => {
		running.add(work);
		void work.then(() => running.delete(work));
	};

	const credentialPath = join(bindingDir, `${owner.id}.json`);

	const readCredential = (): ReadCredential => {
		let text: string;
		try {
			text = readFileSync(credentialPath, "utf8");
		} catch (error) {
			const code =
				error instanceof Error && "code" in error ? error.code : undefined;
			if (code === "ENOENT") return { kind: "missing" };
			log.error("local.credential_unreadable", { path: credentialPath });
			return { kind: "unreadable" };
		}
		try {
			const parsed = CredentialFile.safeParse(JSON.parse(text));
			if (parsed.success && parsed.data.userId === owner.id) {
				return { kind: "present", credential: parsed.data };
			}
		} catch {}
		log.error("local.credential_unreadable", { path: credentialPath });
		return { kind: "unreadable" };
	};

	const writeCredential = (credential: Credential) => {
		mkdirSync(bindingDir, { recursive: true });
		chmodSync(bindingDir, 0o700);
		const temporary = join(
			bindingDir,
			`.${owner.id}.${randomBytes(8).toString("hex")}.tmp`,
		);
		try {
			writeFileSync(temporary, `${JSON.stringify(credential)}\n`, {
				mode: 0o600,
			});
			renameSync(temporary, credentialPath);
		} catch (error) {
			try {
				unlinkSync(temporary);
			} catch {}
			throw error;
		}
		chmodSync(credentialPath, 0o600);
	};

	const mint = async (): Promise<Credential | undefined> => {
		const token = newToken.machine();
		const machine: MachineRecord = {
			id: newId.machine(),
			ownerId: owner.id,
			name: machineName,
			createdAt: new Date().toISOString(),
		};
		const credential: Credential = {
			userId: owner.id,
			machineId: machine.id,
			token,
			revoked: false,
		};
		try {
			await store.insertMachine(machine, hashToken(token));
		} catch (error) {
			log.error("local.machine_failed", { error: loggedError(error) });
			return undefined;
		}
		try {
			writeCredential(credential);
		} catch (error) {
			log.error("local.machine_failed", {
				machineId: machine.id,
				error: loggedError(error),
			});
			await store
				.revokeMachine(machine.id, owner.id, new Date().toISOString())
				.catch((revokeError: unknown) => {
					log.error("local.machine_unrecorded", {
						machineId: machine.id,
						error: loggedError(revokeError),
					});
				});
			return undefined;
		}
		log.info("local.machine_created", { machineId: machine.id });
		return credential;
	};

	const run = async (credential: Credential, abort: AbortController) => {
		const { machineId } = credential;
		let end: Awaited<ReturnType<LocalMachineLink>>;
		try {
			mkdirSync(workspacesRoot, { recursive: true });
			end = await connect({
				serverUrl: serverUrl ?? "",
				token: credential.token,
				workspacesRoot,
				log,
				signal: abort.signal,
			});
		} catch (error) {
			log.error("local.machine_stopped", {
				machineId,
				error: loggedError(error),
			});
			end = "stopped";
		}
		if (end === "token-rejected") {
			try {
				writeCredential({ ...credential, revoked: true });
			} catch (error) {
				log.error("local.machine_revoke_unrecorded", {
					machineId,
					error: loggedError(error),
				});
			}
			log.info("local.machine_revoked", { machineId });
			state = { status: "revoked" };
			return;
		}
		if (end === "replaced") log.info("local.machine_replaced", { machineId });
		state = { status: "idle" };
	};

	const start = (credential: Credential) => {
		if (stopped) return;
		const abort = new AbortController();
		state = { status: "live", abort, machineId: credential.machineId };
		track(run(credential, abort));
	};

	const attach = async () => {
		const read = readCredential();
		if (read.kind === "unreadable") return;
		if (read.kind === "present" && read.credential.revoked) {
			state = { status: "revoked" };
			return;
		}
		state = { status: "minting" };
		const credential = read.kind === "present" ? read.credential : await mint();
		if (credential === undefined) state = { status: "idle" };
		else start(credential);
	};

	return {
		bind: (url) => {
			if (serverUrl !== undefined || stopped) return;
			serverUrl = url;
			track(attach());
		},
		reconnectNeeded: (user) =>
			user.id === owner.id && state.status === "revoked",
		reconnect: (user) => {
			if (user.id !== owner.id || state.status !== "revoked" || stopped) {
				return false;
			}
			state = { status: "minting" };
			track(
				mint().then((credential) => {
					if (credential === undefined) state = { status: "revoked" };
					else start(credential);
				}),
			);
			return true;
		},
		stop: async () => {
			stopped = true;
			if (state.status === "live") {
				onStop?.(state.machineId);
				state.abort.abort();
			}
			while (running.size > 0) await Promise.all(running);
		},
	};
};

// Sign-ins and sign-outs on a server, as the sessions see them.
export type SignIns = {
	signedIn(user: User, session: SessionKey): void;
	signedOut(match: { session: SessionKey } | { user: UserId }): void;
	keptSession(userId: UserId, session: SessionKey): void;
};

// This computer as a machine of whoever signs in on this server, as the
// desktop app does with an existing database. Signing in moves this computer
// to that person; signing out, or a reset that ends all their sessions,
// disconnects it. Each change waits for the one before it.
export const followSignIns = (
	open: (owner: User) => LocalComputer,
): LocalComputer & SignIns => {
	let current:
		| { owner: User; session: SessionKey; computer: LocalComputer }
		| undefined;
	let serverUrl: string | undefined;
	let stopped = false;
	let tail = Promise.resolve();
	const inTurn = (work: () => Promise<void> | void) => {
		tail = tail.then(work, work);
	};
	const leave = async () => {
		const left = current;
		current = undefined;
		await left?.computer.stop();
	};

	return {
		signedIn: (user, session) =>
			inTurn(async () => {
				if (stopped) return;
				if (current?.owner.id === user.id) {
					current.session = session;
					return;
				}
				await leave();
				current = { owner: user, session, computer: open(user) };
				if (serverUrl !== undefined) current.computer.bind(serverUrl);
			}),
		signedOut: (match) =>
			inTurn(async () => {
				const ends =
					"session" in match
						? current?.session === match.session
						: current?.owner.id === match.user;
				if (ends) await leave();
			}),
		keptSession: (userId, session) =>
			inTurn(() => {
				if (current?.owner.id === userId) current.session = session;
			}),
		bind: (url) => {
			serverUrl ??= url;
			current?.computer.bind(url);
		},
		reconnectNeeded: (user) => current?.computer.reconnectNeeded(user) ?? false,
		reconnect: (user) => current?.computer.reconnect(user) ?? false,
		stop: async () => {
			stopped = true;
			inTurn(leave);
			await tail;
		},
	};
};
