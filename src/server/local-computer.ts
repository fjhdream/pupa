import {
	chmodSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
	type MachineOptions,
	MachineReplacedError,
	MachineTokenRejectedError,
	runMachine,
} from "../machine/run-machine.ts";
import { MachineToken, type User } from "../shared/api.ts";
import { MachineId, newId, UserId } from "../shared/ids.ts";
import { hashToken, newToken } from "./auth.ts";
import type { Logger } from "./log.ts";
import type { Runners } from "./runs.ts";
import type { MachineRecord, Store } from "./store.ts";

const CredentialFile = z.object({
	userId: UserId,
	machineId: MachineId,
	token: MachineToken,
	revoked: z.boolean(),
});

type DesktopMachineCredential = z.infer<typeof CredentialFile>;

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

export type LocalComputerConfig = {
	bindingDir: string;
	workspaceDir: string;
	machineName: string;
	runners: Runners;
	probe?: MachineOptions["probe"];
};

export type LocalComputer = {
	signedIn(user: User): void;
	signedOut(): void;
	bind(url: string): void;
	stop(): Promise<void>;
};

export const createLocalComputer = ({
	store,
	log,
	bindingDir,
	workspaceDir,
	machineName,
	runners,
	probe,
}: LocalComputerConfig & {
	store: Store;
	log: Logger;
}): LocalComputer => {
	let state: DesktopLink = { status: "stopped" };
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

	const readCredential = (
		userId: UserId,
	): DesktopMachineCredential | undefined => {
		try {
			const parsed = CredentialFile.safeParse(
				JSON.parse(readFileSync(credentialPath(userId), "utf8")),
			);
			return parsed.success && parsed.data.userId === userId
				? parsed.data
				: undefined;
		} catch {
			return undefined;
		}
	};

	const writeCredential = (credential: DesktopMachineCredential) => {
		mkdirSync(bindingDir, { recursive: true, mode: 0o700 });
		chmodSync(bindingDir, 0o700);
		const path = credentialPath(credential.userId);
		const temporary = join(
			bindingDir,
			`.${credential.userId}.${process.pid}.tmp`,
		);
		writeFileSync(temporary, `${JSON.stringify(credential)}\n`, {
			mode: 0o600,
		});
		renameSync(temporary, path);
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
		writeCredential(credential);
		log.info("desktop.machine_created", {
			machineId: machine.id,
			userId: user.id,
		});
		return credential;
	};

	const current = () =>
		state.status === "live" || state.status === "revoked" ? state : undefined;

	const attach = async (user: User) => {
		const active = current();
		if (active?.userId === user.id) return;
		if (state.status === "live") state.abort.abort();

		generation += 1;
		const turn = generation;
		state = { status: "starting", userId: user.id, generation: turn };
		let credential = readCredential(user.id);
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

		const abort = new AbortController();
		state = {
			status: "live",
			userId: user.id,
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

	const run = async (
		credential: DesktopMachineCredential,
		abort: AbortController,
		turn: number,
	) => {
		const url = serverUrl ?? (await urlReady);
		if (url === "" || abort.signal.aborted || generation !== turn) return;
		try {
			mkdirSync(workspaceDir, { recursive: true });
			await runMachine({
				serverUrl: url,
				token: credential.token,
				workspaceDir,
				runners,
				log,
				signal: abort.signal,
				...(probe === undefined ? {} : { probe }),
			});
		} catch (error) {
			if (generation !== turn) return;
			if (error instanceof MachineTokenRejectedError) {
				try {
					writeCredential({ ...credential, revoked: true });
				} catch (writeError) {
					log.error("desktop.machine_revoke_unrecorded", {
						machineId: credential.machineId,
						userId: credential.userId,
						error: writeError,
					});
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
			if (error instanceof MachineReplacedError) {
				log.info("desktop.machine_replaced", {
					machineId: credential.machineId,
				});
			} else {
				log.error("desktop.machine_stopped", {
					machineId: credential.machineId,
					userId: credential.userId,
					error,
				});
			}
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
		epoch += 1;
		generation += 1;
		if (state.status === "live") state.abort.abort();
		state = { status: "stopped" };
	};

	return {
		signedIn: (user) => {
			const queuedAt = epoch;
			const run = tail.then(() => {
				if (epoch !== queuedAt) return;
				return attach(user);
			});
			tail = run.then(
				() => undefined,
				(error: unknown) => {
					log.error("desktop.machine_failed", { userId: user.id, error });
				},
			);
		},
		signedOut: leave,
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
