import { randomBytes } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { MachineId, UserId } from "../../packages/contract/src/ids.ts";
import { MachineToken } from "../../packages/contract/src/machine-api.ts";
import { versionHeaders } from "../../packages/contract/src/version.ts";
import {
	CreatedMachine,
	paths,
	Session,
} from "../../packages/contract/src/web-api.ts";
import type { LocalMachineLink } from "../machine/link.ts";
import { readInstallation } from "../machine/resident.ts";
import { savedTokenFor } from "../machine/saved-token.ts";
import {
	createFetchMachineTransport,
	createPooledMachineTransport,
	type MachineTransport,
} from "../machine/transport.ts";
import { whoseToken } from "../machine/whose-token.ts";
import type { Logger } from "../runtime/log.ts";

const CredentialFile = z.object({
	userId: UserId,
	machineId: MachineId,
	token: MachineToken,
	revoked: z.boolean(),
});

type Credential = z.infer<typeof CredentialFile>;

const tokenText = /\bpmt_[A-Za-z0-9_-]{43}\b/g;

const loggedError = (error: unknown) => {
	if (!(error instanceof Error)) return { name: "Error", message: "unknown" };
	return {
		name: error.name,
		message: error.message.replace(tokenText, "pmt_…"),
	};
};

const sessionCookie = "pupa_session";

export type RemoteMachineEnd =
	| "stopped"
	| "token-rejected"
	| "replaced"
	| "signed-out"
	| "revoked";

const readJson = async (response: Response): Promise<unknown> => {
	const text = await response.text();
	if (text === "") return null;
	return JSON.parse(text) as unknown;
};

const signedInUser = async (
	serverUrl: string,
	cookie: string,
	transport: MachineTransport,
	signal: AbortSignal,
): Promise<UserId | undefined> => {
	if (cookie === "") return undefined;
	const response = await transport.fetch(new URL(paths.session, serverUrl), {
		headers: { ...versionHeaders("web"), cookie },
		redirect: "error",
		requestClass: "sync-meta",
		signal,
	});
	if (!response.ok) {
		await response.body?.cancel();
		return undefined;
	}
	const session = Session.safeParse(await readJson(response));
	return session.success && session.data.state === "signed-in"
		? session.data.user.id
		: undefined;
};

const writeCredential = (file: string, credential: Credential) => {
	const directory = dirname(file);
	mkdirSync(directory, { recursive: true });
	chmodSync(directory, 0o700);
	const temporary = join(
		directory,
		`.${credential.userId}.${randomBytes(8).toString("hex")}.tmp`,
	);
	writeFileSync(temporary, `${JSON.stringify(credential)}\n`, { mode: 0o600 });
	try {
		renameSync(temporary, file);
	} catch (error) {
		try {
			unlinkSync(temporary);
		} catch {}
		throw error;
	}
	chmodSync(file, 0o600);
};

const readCredential = (
	file: string,
	userId: UserId,
): Credential | "missing" | "unreadable" => {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		const code =
			error instanceof Error && "code" in error ? error.code : undefined;
		return code === "ENOENT" ? "missing" : "unreadable";
	}
	try {
		const parsed = CredentialFile.safeParse(JSON.parse(text));
		if (!parsed.success || parsed.data.userId !== userId) return "unreadable";
		return parsed.data;
	} catch {
		return "unreadable";
	}
};

const mint = async (
	serverUrl: string,
	cookie: string,
	machineName: string,
	file: string,
	userId: UserId,
	transport: MachineTransport,
	signal: AbortSignal,
	log: Logger,
): Promise<Credential | undefined> => {
	const response = await transport.fetch(new URL(paths.machines, serverUrl), {
		method: "POST",
		headers: {
			...versionHeaders("web"),
			cookie,
			"content-type": "application/json",
		},
		body: JSON.stringify({ name: machineName }),
		redirect: "error",
		requestClass: "control-post",
		signal,
	});
	if (response.status !== 201) {
		await response.body?.cancel();
		log.error("desktop.machine_failed", { status: response.status });
		return undefined;
	}
	const created = CreatedMachine.safeParse(await readJson(response));
	if (!created.success) {
		log.error("desktop.machine_failed", { status: response.status });
		return undefined;
	}
	const credential: Credential = {
		userId,
		machineId: created.data.machine.id,
		token: created.data.token,
		revoked: false,
	};
	try {
		writeCredential(file, credential);
	} catch (error) {
		log.error("desktop.machine_failed", {
			machineId: credential.machineId,
			error: loggedError(error),
		});
		await transport
			.fetch(new URL(paths.machine(credential.machineId), serverUrl), {
				method: "DELETE",
				headers: {
					...versionHeaders("web"),
					cookie,
					"content-type": "application/json",
				},
				redirect: "error",
				requestClass: "control-post",
			})
			.then((res) => res.body?.cancel())
			.catch(() => undefined);
		return undefined;
	}
	log.info("desktop.machine_created", { machineId: credential.machineId });
	return credential;
};

// /connect.sh and the app share one saved token per server. A computer that is
// connected through it already must not become a second machine.
async function adoptSavedToken(
	serverUrl: string,
	userId: UserId,
	file: string,
	transport: MachineTransport,
	signal: AbortSignal,
	log: Logger,
): Promise<Credential | "none" | "unknown"> {
	const saved = savedTokenFor(serverUrl);
	const token = saved.read();
	if (token === undefined) return "none";
	const owner = await whoseToken(transport, serverUrl, token, signal);
	switch (owner.kind) {
		case "known": {
			if (owner.machine.ownerId !== userId) return "none";
			const { machineId } = owner.machine;
			const credential: Credential = {
				userId,
				machineId,
				token,
				revoked: false,
			};
			writeCredential(file, credential);
			log.info("desktop.machine_adopted", { machineId });
			return credential;
		}
		case "rejected":
			saved.forget(token);
			return "none";
		case "unsupported":
			return "none";
		case "unreachable":
			log.warn("desktop.saved_machine_unknown", { reason: owner.reason });
			return "unknown";
		default: {
			const unreachable: never = owner;
			return unreachable;
		}
	}
}

export const connectRemoteMachine = async ({
	serverUrl,
	cookie,
	machineName,
	workspacesRoot,
	bindingDir,
	log,
	signal,
	connect,
	transport,
	fetch: fetchImpl = fetch,
	confirmRevoked = false,
}: {
	serverUrl: string;
	cookie: string;
	machineName: string;
	workspacesRoot: string;
	bindingDir: string;
	log: Logger;
	signal: AbortSignal;
	connect: LocalMachineLink;
	transport?: MachineTransport;
	fetch?: typeof fetch;
	// A rejected token stays revoked until the person confirms a new one.
	confirmRevoked?: boolean;
}): Promise<RemoteMachineEnd> => {
	const ownsTransport = transport === undefined && fetchImpl === fetch;
	const resolvedTransport =
		transport ??
		(fetchImpl === fetch
			? createPooledMachineTransport()
			: createFetchMachineTransport(fetchImpl));
	try {
		let file: string;
		let userId: UserId | undefined;
		let first: Credential | "revoked" | undefined;
		try {
			userId = await signedInUser(serverUrl, cookie, resolvedTransport, signal);
			if (userId === undefined || signal.aborted) return "signed-out";
			file = join(bindingDir, `${userId}.json`);
			mkdirSync(workspacesRoot, { recursive: true });

			const read = readCredential(file, userId);
			const own =
				read === "missing" || read === "unreadable" ? undefined : read;
			const usable = own !== undefined && !own.revoked;
			const wouldMint =
				read === "missing" || (own?.revoked === true && confirmRevoked);
			const isInstalled = readInstallation(serverUrl) !== undefined;
			const isOwnSaved =
				usable && savedTokenFor(serverUrl).read() === own.token;
			const adopted =
				wouldMint || (isInstalled && !isOwnSaved)
					? await adoptSavedToken(
							serverUrl,
							userId,
							file,
							resolvedTransport,
							signal,
							log,
						)
					: "none";
			if (adopted === "unknown") return "stopped";
			if (adopted !== "none") {
				first = adopted;
			} else if (read === "unreadable") {
				log.error("desktop.credential_unreadable", { path: file });
				first = undefined;
			} else if (usable) {
				first = own;
			} else if (!wouldMint) {
				log.info("desktop.machine_revoked", { machineId: own?.machineId });
				first = "revoked";
			} else {
				first = await mint(
					serverUrl,
					cookie,
					machineName,
					file,
					userId,
					resolvedTransport,
					signal,
					log,
				);
			}
		} finally {
			if (ownsTransport) {
				await resolvedTransport.close().catch(() => {});
			}
		}

		const run = async (
			credential: Credential,
		): Promise<Exclude<RemoteMachineEnd, "signed-out">> => {
			let end: Exclude<RemoteMachineEnd, "signed-out">;
			try {
				end = await connect({
					serverUrl,
					token: credential.token,
					workspacesRoot,
					log,
					signal,
				});
			} catch (error) {
				if (!signal.aborted) {
					log.error("desktop.machine_stopped", {
						machineId: credential.machineId,
						error: loggedError(error),
					});
				}
				return "stopped";
			}
			if (end === "token-rejected") {
				try {
					writeCredential(file, { ...credential, revoked: true });
				} catch (error) {
					log.error("desktop.machine_revoke_unrecorded", {
						machineId: credential.machineId,
						error: loggedError(error),
					});
				}
				log.info("desktop.machine_revoked", {
					machineId: credential.machineId,
				});
			}
			return end;
		};

		if (first === "revoked") return "revoked";
		if (first === undefined || signal.aborted) {
			if (!signal.aborted) {
				const read = readCredential(file, userId);
				if (read !== "missing" && read !== "unreadable" && read.revoked) {
					return "revoked";
				}
			}
			return "stopped";
		}
		return run(first);
	} catch (error) {
		if (!signal.aborted) {
			log.error("desktop.machine_stopped", { error: loggedError(error) });
		}
		return "stopped";
	}
};

const firstBackoffMs = 1000;
const maxBackoffMs = 60_000;

export const followRemoteSignIn = ({
	readCookie,
	watch,
	start,
	leave,
	log,
	onChange,
	now = Date.now,
}: {
	readCookie(): Promise<string | undefined>;
	watch(refresh: () => void): () => void;
	start(
		cookie: string,
		signal: AbortSignal,
		confirmRevoked?: boolean,
	): Promise<RemoteMachineEnd>;
	/** Takes this computer off the service after a sign-out. */
	leave(): Promise<void>;
	log: Logger;
	onChange?: () => void;
	now?: () => number;
}): {
	reconnectNeeded(): boolean;
	reconnect(): boolean;
	/** Stops following. A program in the background keeps running. */
	stop(): Promise<void>;
	/** Stops following and takes this computer off the service. */
	stopAndLeave(): Promise<void>;
} => {
	let stopped = false;
	let current: { cookie: string; abort: AbortController } | undefined;
	let latest: string | undefined;
	let pending = false;
	let pumping = false;
	let tail = Promise.resolve();
	// A cookie whose stream was taken over, or whose machine was revoked.
	// A different cookie may connect. A revoked machine waits for reconnect().
	let held: string | undefined;
	let revoked = false;
	let confirming = false;
	let confirmNext = false;
	let cooled: string | undefined;
	let retryNotBefore = 0;
	let backoffMs = firstBackoffMs;

	const enqueue = (work: () => Promise<void>) => {
		tail = tail.then(work, work);
		return tail;
	};

	const pump = () => {
		if (pumping) return;
		pumping = true;
		void enqueue(async () => {
			try {
				// A sign-out still counts when the app quits right after it.
				while (pending && (!stopped || latest === undefined)) {
					pending = false;
					const cookie = latest;
					if (cookie === undefined) {
						const wasRevoked = revoked;
						held = undefined;
						revoked = false;
						confirming = false;
						confirmNext = false;
						cooled = undefined;
						backoffMs = firstBackoffMs;
						retryNotBefore = 0;
						current?.abort.abort();
						if (wasRevoked) onChange?.();
						await leave();
						continue;
					}
					if (cookie === held || cookie === current?.cookie) continue;
					if (cooled === cookie && now() < retryNotBefore) continue;
					current?.abort.abort();
					const abort = new AbortController();
					current = { cookie, abort };
					const confirm = confirmNext;
					confirmNext = false;
					let end: RemoteMachineEnd = "stopped";
					try {
						end = await start(cookie, abort.signal, confirm);
					} catch (error) {
						if (!abort.signal.aborted) {
							log.error("desktop.machine_stopped", {
								error: loggedError(error),
							});
						}
						end = "stopped";
					} finally {
						if (current?.abort === abort) current = undefined;
						confirming = false;
					}
					if (stopped || abort.signal.aborted) continue;
					if (end === "replaced") {
						held = cookie;
						continue;
					}
					if (end === "token-rejected" || end === "revoked") {
						held = cookie;
						if (!revoked) {
							revoked = true;
							onChange?.();
						}
						continue;
					}
					if (end === "stopped" || end === "signed-out") {
						cooled = cookie;
						retryNotBefore = now() + backoffMs;
						backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
						continue;
					}
					cooled = undefined;
					backoffMs = firstBackoffMs;
					retryNotBefore = 0;
				}
			} finally {
				pumping = false;
				if (pending && !stopped) pump();
			}
		});
	};

	const apply = (cookie: string | undefined) => {
		if (cookie === undefined && latest === undefined) return;
		if (cookie !== undefined && cookie === held) return;
		if (cookie !== undefined && cookie === current?.cookie && !pending) return;
		if (cookie !== undefined && cooled === cookie && now() < retryNotBefore) {
			return;
		}
		if (cooled !== undefined && cooled !== cookie) {
			cooled = undefined;
			backoffMs = firstBackoffMs;
			retryNotBefore = 0;
		}
		if (cookie === undefined) held = undefined;
		latest = cookie;
		pending = true;
		if (current !== undefined && current.cookie !== cookie) {
			current.abort.abort();
		}
		pump();
	};

	const refresh = () => {
		void readCookie().then(
			(cookie) => {
				if (!stopped) apply(cookie);
			},
			(error) => {
				if (stopped) return;
				log.error("desktop.session_cookie_unreadable", {
					error: loggedError(error),
				});
			},
		);
	};
	const unwatch = watch(refresh);
	refresh();
	function stop() {
		stopped = true;
		unwatch();
		current?.abort.abort();
		return tail;
	}
	return {
		reconnectNeeded: () => revoked && !stopped,
		reconnect: () => {
			if (!revoked || stopped || confirming || latest === undefined)
				return false;
			confirming = true;
			revoked = false;
			held = undefined;
			confirmNext = true;
			pending = true;
			onChange?.();
			pump();
			return true;
		},
		stop,
		stopAndLeave: () => {
			void stop();
			return enqueue(leave);
		},
	};
};

export const serverSessionCookie = (
	value: string | undefined,
): string | undefined =>
	value === undefined || value === "" ? undefined : `${sessionCookie}=${value}`;

export const serverSession = (
	{ cookies }: Electron.Session,
	origin: string,
) => {
	const url = `${origin}/`;
	return {
		readCookie: async () => {
			const found = await cookies.get({ url, name: sessionCookie });
			return serverSessionCookie(found[0]?.value);
		},
		watch: (refresh: () => void) => {
			const onChange = (_event: Electron.Event, cookie: Electron.Cookie) => {
				if (cookie.name === sessionCookie) refresh();
			};
			cookies.on("changed", onChange);
			const timer = setInterval(refresh, 1000);
			return () => {
				cookies.removeListener("changed", onChange);
				clearInterval(timer);
			};
		},
	};
};
