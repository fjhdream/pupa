import type { z } from "zod";
import {
	newId,
	type RunId,
	type TraceId,
} from "../../packages/contract/src/ids.ts";
import {
	type MachineDirectUploadTarget,
	type MachineToken,
	machineRunEpochHeader,
} from "../../packages/contract/src/machine-api.ts";
import {
	traceIdHeader,
	versionHeaders,
} from "../../packages/contract/src/version.ts";
import { artifactRunHeader } from "../../packages/contract/src/workspaces.ts";
import { responseTraceId } from "./diagnostics.ts";
import type { MachineFetchInit, MachineTransport } from "./transport.ts";

// What every sync operation needs to reach the server.
export interface SyncLink {
	serverUrl: string;
	token: MachineToken;
	traceId?: TraceId;
	signal?: AbortSignal;
	transport: MachineTransport;
}

export type SyncClient = ReturnType<typeof createSyncClient>;

export class WorkspaceSyncHttpError extends Error {
	override name = "WorkspaceSyncHttpError";
	readonly status: number;
	readonly retryable: boolean;
	readonly traceId?: string;

	constructor(message: string, status: number, traceId?: string) {
		super(message);
		this.status = status;
		this.retryable = status === 429 || status >= 500;
		if (traceId !== undefined) {
			this.traceId = traceId;
		}
	}
}

// Ties a request to the run it belongs to, so the server can refuse a run that
// lost its lease.
export function runHeaders(
	runId: RunId | undefined,
	runEpoch: number | undefined,
): Record<string, string> {
	if (runId === undefined) return {};
	return {
		[artifactRunHeader]: runId,
		...(runEpoch === undefined
			? {}
			: { [machineRunEpochHeader]: String(runEpoch) }),
	};
}

// Each request takes the start of its error message, such as "Failed to fetch
// workspace manifest", and throws a WorkspaceSyncHttpError for a refusal.
export function createSyncClient({
	serverUrl,
	token,
	traceId = newId.trace(),
	signal,
	transport,
}: SyncLink) {
	const ownHeaders = {
		...versionHeaders("machine"),
		authorization: `Bearer ${token}`,
		[traceIdHeader]: traceId,
	};

	async function send(
		url: URL,
		failure: string,
		init: MachineFetchInit,
	): Promise<Response> {
		const response = await transport.fetch(url, {
			...init,
			redirect: "error",
			signal,
		});
		if (response.ok) return response;
		await response.body?.cancel();
		throw new WorkspaceSyncHttpError(
			`${failure} (HTTP ${response.status}).`,
			response.status,
			responseTraceId(response, traceId),
		);
	}

	function request(
		path: string,
		failure: string,
		{
			headers,
			...init
		}: MachineFetchInit & { headers?: Record<string, string> },
	): Promise<Response> {
		return send(new URL(path, serverUrl), failure, {
			...init,
			headers: { ...ownHeaders, ...headers },
		});
	}

	function postJson(
		path: string,
		failure: string,
		body: unknown,
		headers?: Record<string, string>,
	): Promise<Response> {
		return request(path, failure, {
			method: "POST",
			headers: { "content-type": "application/json", ...headers },
			body: JSON.stringify(body),
			requestClass: "sync-meta",
		});
	}

	async function download(
		target: string,
		failure: string,
	): Promise<Uint8Array> {
		const url = new URL(target, serverUrl);
		// A direct link leads to the object storage, which must not see the token.
		const own = url.origin === new URL(serverUrl).origin;
		const response = await send(url, failure, {
			method: "GET",
			...(own ? { headers: ownHeaders } : {}),
			requestClass: "blob-transfer",
		});
		return new Uint8Array(await response.arrayBuffer());
	}

	// Asks for a direct upload to the object storage. A server without that
	// route answers 404 and takes the bytes itself.
	async function openUpload<T>(
		path: string,
		failure: string,
		body: unknown,
		schema: z.ZodType<T>,
	): Promise<T | undefined> {
		try {
			const response = await postJson(path, failure, body);
			const parsed = schema.safeParse(
				await response.json().catch(() => undefined),
			);
			return parsed.success ? parsed.data : undefined;
		} catch (error) {
			if (error instanceof WorkspaceSyncHttpError && error.status === 404) {
				return undefined;
			}
			throw error;
		}
	}

	async function sendUpload(
		{ method, url, headers }: MachineDirectUploadTarget,
		failure: string,
		bytes: Uint8Array,
	): Promise<void> {
		const response = await send(new URL(url, serverUrl), failure, {
			method,
			headers,
			body: Uint8Array.from(bytes),
			requestClass: "blob-transfer",
		});
		await response.body?.cancel();
	}

	return { request, postJson, download, openUpload, sendUpload };
}
