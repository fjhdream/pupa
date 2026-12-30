import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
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
import { savedTokenFor, writePrivateFile } from "../machine/saved-token.ts";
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

export function loggedError(error: unknown) {
	if (!(error instanceof Error)) return { name: "Error", message: "unknown" };
	return {
		name: error.name,
		message: error.message.replace(tokenText, "pmt_…"),
	};
}

export type RemoteMachineEnd =
	| "stopped"
	| "token-rejected"
	| "replaced"
	| "signed-out"
	| "revoked";

async function readJson(response: Response): Promise<unknown> {
	const text = await response.text();
	if (text === "") return null;
	return JSON.parse(text) as unknown;
}

async function signedInUser(
	serverUrl: string,
	cookie: string,
	transport: MachineTransport,
	signal: AbortSignal,
): Promise<UserId | undefined> {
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
}

function writeCredential(file: string, credential: Credential) {
	writePrivateFile(file, `${JSON.stringify(credential)}\n`);
}

function readCredential(
	file: string,
	userId: UserId,
): Credential | "missing" | "unreadable" {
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
}

// Whose machine this computer becomes, and where it keeps the token.
interface Registration {
	serverUrl: string;
	cookie: string;
	userId: UserId;
	file: string;
	transport: MachineTransport;
	signal: AbortSignal;
	log: Logger;
}

const answerGraceMs = 3000;

/** Aborts `ms` after `signal` does. */
function abortLater(signal: AbortSignal, ms: number) {
	const later = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	function onAbort() {
		timer = setTimeout(() => later.abort(signal.reason), ms);
	}
	signal.addEventListener("abort", onAbort, { once: true });
	return {
		signal: later.signal,
		clear() {
			signal.removeEventListener("abort", onAbort);
			clearTimeout(timer);
		},
	};
}

async function mint(
	{ serverUrl, cookie, userId, file, transport, signal, log }: Registration,
	machineName: string,
): Promise<Credential | undefined> {
	signal.throwIfAborted();
	// The server may have made the machine when the app quits. Without its token
	// the next start would make another one.
	const grace = abortLater(signal, answerGraceMs);
	const headers = {
		...versionHeaders("web"),
		cookie,
		"content-type": "application/json",
	};
	try {
		const response = await transport.fetch(new URL(paths.machines, serverUrl), {
			method: "POST",
			headers,
			body: JSON.stringify({ name: machineName }),
			redirect: "error",
			requestClass: "control-post",
			signal: grace.signal,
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
					headers,
					redirect: "error",
					requestClass: "control-post",
					signal: grace.signal,
				})
				.then((res) => res.body?.cancel())
				.catch(() => undefined);
			return undefined;
		}
		log.info("desktop.machine_created", { machineId: credential.machineId });
		return credential;
	} finally {
		grace.clear();
	}
}

// /connect.sh and the app share one saved token per server. A computer that is
// connected through it already must not become a second machine.
async function adoptSavedToken({
	serverUrl,
	userId,
	file,
	transport,
	signal,
	log,
}: Registration): Promise<Credential | "none" | "unknown"> {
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

async function credentialFor(
	registration: Registration,
	machineName: string,
	confirmRevoked: boolean,
): Promise<Credential | "revoked" | "stopped"> {
	const { serverUrl, userId, file, log } = registration;
	const read = readCredential(file, userId);
	const own = read === "missing" || read === "unreadable" ? undefined : read;
	const usable = own !== undefined && !own.revoked;
	const wouldMint =
		read === "missing" || (own?.revoked === true && confirmRevoked);
	const isInstalled = readInstallation(serverUrl) !== undefined;
	const isOwnSaved = usable && savedTokenFor(serverUrl).read() === own.token;
	if (wouldMint || (isInstalled && !isOwnSaved)) {
		const adopted = await adoptSavedToken(registration);
		if (adopted === "unknown") return "stopped";
		if (adopted !== "none") return adopted;
	}
	if (read === "unreadable") {
		log.error("desktop.credential_unreadable", { path: file });
		return "stopped";
	}
	if (usable) return own;
	if (!wouldMint) {
		log.info("desktop.machine_revoked", { machineId: own?.machineId });
		return "revoked";
	}
	const minted = await mint(registration, machineName);
	return minted ?? (own === undefined ? "stopped" : "revoked");
}

export async function connectRemoteMachine({
	serverUrl,
	cookie,
	machineName,
	workspacesRoot,
	bindingDir,
	log,
	signal,
	connect,
	transport: givenTransport,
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
}): Promise<RemoteMachineEnd> {
	const ownsTransport = givenTransport === undefined && fetchImpl === fetch;
	const transport =
		givenTransport ??
		(fetchImpl === fetch
			? createPooledMachineTransport()
			: createFetchMachineTransport(fetchImpl));
	let machineId: MachineId | undefined;
	try {
		let file: string;
		let credential: Credential | "revoked" | "stopped";
		try {
			const userId = await signedInUser(serverUrl, cookie, transport, signal);
			if (userId === undefined || signal.aborted) return "signed-out";
			file = join(bindingDir, `${userId}.json`);
			mkdirSync(workspacesRoot, { recursive: true });
			credential = await credentialFor(
				{ serverUrl, cookie, userId, file, transport, signal, log },
				machineName,
				confirmRevoked,
			);
		} finally {
			if (ownsTransport) {
				await transport.close().catch(() => {});
			}
		}
		if (credential === "revoked") return "revoked";
		if (credential === "stopped" || signal.aborted) return "stopped";

		machineId = credential.machineId;
		const end = await connect({
			serverUrl,
			token: credential.token,
			workspacesRoot,
			log,
			signal,
		});
		if (end === "token-rejected") {
			try {
				writeCredential(file, { ...credential, revoked: true });
			} catch (error) {
				log.error("desktop.machine_revoke_unrecorded", {
					machineId,
					error: loggedError(error),
				});
			}
			log.info("desktop.machine_revoked", { machineId });
		}
		return end;
	} catch (error) {
		if (!signal.aborted) {
			log.error("desktop.machine_stopped", {
				machineId,
				error: loggedError(error),
			});
		}
		return "stopped";
	}
}
