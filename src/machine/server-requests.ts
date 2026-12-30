import {
	ApiError,
	type ApiErrorCode,
} from "../../packages/contract/src/errors.ts";
import type { TraceId } from "../../packages/contract/src/ids.ts";
import type { MachineToken } from "../../packages/contract/src/machine-api.ts";
import {
	fenceReasonHeader,
	traceIdHeader,
	versionHeaders,
} from "../../packages/contract/src/version.ts";
import { responseCorrelation } from "./diagnostics.ts";
import type { MachineRequestClass, MachineTransport } from "./transport.ts";

const maxErrorChars = 16 * 1024;

/** The server this program works for, and how it reaches it. */
export interface MachineServer {
	readonly serverUrl: string;
	readonly token: MachineToken;
	readonly transport: MachineTransport;
}

export function machineHeaders(token: MachineToken): Record<string, string> {
	return {
		...versionHeaders("machine"),
		authorization: `Bearer ${token}`,
	};
}

/** Posts JSON to the server. Throws when no answer arrives. */
export async function postJson(
	{ serverUrl, token, transport }: MachineServer,
	path: string,
	body: unknown,
	{
		traceId,
		...options
	}: {
		traceId: TraceId;
		requestClass: MachineRequestClass;
		signal: AbortSignal;
		waitMs?: number;
	},
) {
	const response = await transport.fetch(new URL(path, serverUrl), {
		method: "POST",
		headers: {
			...machineHeaders(token),
			[traceIdHeader]: traceId,
			"content-type": "application/json",
		},
		body: JSON.stringify(body),
		redirect: "error",
		...options,
	});
	return {
		response,
		correlation: responseCorrelation(response, traceId),
		fenceReason: response.headers.get(fenceReasonHeader) ?? undefined,
	};
}

export type ServerAnswer = Awaited<ReturnType<typeof postJson>>;

export async function errorCodeOf(
	response: Response,
): Promise<ApiErrorCode | undefined> {
	if (response.ok) {
		await response.body?.cancel();
		return undefined;
	}
	const error = await readBoundedJson(response, maxErrorChars);
	return ApiError.safeParse(error).data?.error.code;
}

/** Undefined when the body is broken, too long or not JSON. */
export async function readBoundedJson(
	response: Response,
	maxChars: number,
): Promise<unknown> {
	if (response.body === null) return undefined;
	let text = "";
	try {
		for await (const chunk of response.body.pipeThrough(
			new TextDecoderStream(),
		)) {
			text += chunk;
			// Leaving the loop cancels the rest of the body.
			if (text.length >= maxChars) return undefined;
		}
		return JSON.parse(text);
	} catch {
		// The caller treats every unreadable answer alike.
		return undefined;
	}
}

export function causeOf(error: unknown): unknown {
	return error instanceof Error ? error.cause : undefined;
}
