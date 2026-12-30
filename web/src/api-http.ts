import { ApiError } from "@pupa/contract/errors.ts";
import { newTraceId, RequestId, TraceId } from "@pupa/contract/ids.ts";
import {
	type AnyRoute,
	type BodyOf,
	fillPattern,
	type ParamsOf,
	type ReplyOf,
} from "@pupa/contract/route.ts";
import {
	contextSequenceHeader,
	contractHeader,
	contractVersion,
	traceIdHeader,
} from "@pupa/contract/version.ts";
import { webApi } from "@pupa/contract/web-api.ts";
import { z } from "zod";
import {
	type ClientError,
	type ClientErrorMeta,
	captureResponseCorrelation,
	recordClientError,
} from "./diagnostics/http.ts";
import { getDiagnosticAccountEpoch } from "./diagnostics/hub.ts";
import { announcer } from "./store.ts";

const UnknownApiError = z.object({
	error: z.object({
		code: z.string(),
		message: z.string().min(1),
		traceId: TraceId.optional(),
		requestId: RequestId.optional(),
	}),
});

export type Result<T> =
	| { ok: true; value: T; contextSeq?: number }
	| { ok: false; error: ClientError };

/** One request as diagnostics describe it. */
export interface Exchange {
	readonly route: string;
	readonly method: string;
	readonly traceId: TraceId;
	/** The account that asked. Its failures are not recorded for the next one. */
	readonly epoch: number;
	readonly stage?: string;
	readonly signal?: AbortSignal;
}

const session = announcer();
export const onSessionChanged = session.listen;
export const announceSessionChanged = session.announce;

const outdatedClient = announcer();
let outdated = false;
export const onOutdated = outdatedClient.listen;

export function isOutdated() {
	return outdated;
}

function announceOutdated() {
	if (outdated) return;
	outdated = true;
	outdatedClient.announce();
}

async function readBody(response: Response): Promise<unknown> {
	const text = await response.text();
	if (text === "") return null;
	try {
		return JSON.parse(text);
	} catch {
		// A body that is not JSON fails the schema check.
		return undefined;
	}
}

export function tracedHeaders(
	traceId: TraceId,
	extra?: Record<string, string>,
): Record<string, string> {
	return {
		[contractHeader]: String(contractVersion.web),
		[traceIdHeader]: traceId,
		...extra,
	};
}

function failureOf(payload: unknown, status: number) {
	const known = ApiError.safeParse(payload);
	if (known.success) {
		const { code, message, requestId } = known.data.error;
		return { kind: "api" as const, code, message, requestId };
	}
	const other = UnknownApiError.safeParse(payload);
	if (other.success) {
		const { code: rawCode, message, requestId } = other.data.error;
		return { kind: "unrecognized" as const, message, rawCode, requestId };
	}
	return { kind: "unexpected" as const, status };
}

export async function parseResponse<T>(
	response: Response,
	schema: z.ZodType<T>,
	exchange: Exchange,
): Promise<Result<T>> {
	const { route, method, stage, epoch } = exchange;
	const { status } = response;
	const corr = captureResponseCorrelation(
		response,
		exchange.traceId,
		method,
		route,
		epoch,
	);
	const meta: ClientErrorMeta = {
		...corr,
		httpStatus: status,
		route,
		method,
		serverTiming: response.headers.get("server-timing") || undefined,
		stage,
	};
	const payload = await readBody(response).catch(() => undefined);
	if (response.ok) {
		const parsed = schema.safeParse(payload);
		if (parsed.success) {
			const seq = Number(response.headers.get(contextSequenceHeader));
			return Number.isSafeInteger(seq) && seq > 0
				? { ok: true, value: parsed.data, contextSeq: seq }
				: { ok: true, value: parsed.data };
		}
		const error: ClientError = { kind: "unexpected", status, ...meta };
		recordClientError(error, { schemaMismatch: true }, epoch);
		return { ok: false, error };
	}
	const failure = failureOf(payload, status);
	if (failure.kind === "api") {
		if (failure.code === "unauthenticated") announceSessionChanged();
		if (failure.code === "client_outdated") announceOutdated();
	}
	const error: ClientError = {
		...failure,
		...meta,
		requestId: corr.requestId ?? failure.requestId,
	};
	recordClientError(error, undefined, epoch);
	return { ok: false, error };
}

export function networkFailure(
	cause: unknown,
	{ route, method, traceId, stage, signal, epoch }: Exchange,
): Result<never> {
	const error: ClientError = {
		kind: "network",
		cause,
		traceId,
		route,
		method,
		stage,
	};
	if (!signal?.aborted || signal.reason?.name === "TimeoutError") {
		recordClientError(error, undefined, epoch);
	}
	return { ok: false, error };
}

export async function send<T>(
	exchange: Exchange,
	schema: z.ZodType<T>,
	init: RequestInit,
): Promise<Result<T>> {
	const { route, method, signal } = exchange;
	let response: Response;
	try {
		response = await fetch(route, { ...init, method, signal });
	} catch (cause) {
		return networkFailure(cause, exchange);
	}
	return parseResponse(response, schema, exchange);
}

export function request<T>(
	path: string,
	schema: z.ZodType<T>,
	write?: { method: "POST" | "PUT" | "DELETE"; body?: unknown },
	signal?: AbortSignal,
): Promise<Result<T>> {
	const traceId = newTraceId();
	return send(
		{
			route: path,
			method: write?.method ?? "GET",
			traceId,
			epoch: getDiagnosticAccountEpoch(),
			signal,
		},
		schema,
		write === undefined
			? { headers: tracedHeaders(traceId) }
			: {
					headers: tracedHeaders(traceId, {
						"content-type": "application/json",
					}),
					body:
						write.body === undefined ? undefined : JSON.stringify(write.body),
				},
	);
}

interface Input<R extends AnyRoute> {
	params?: ParamsOf<R>;
	body?: BodyOf<R>;
}

export function call<R extends AnyRoute>(
	route: R,
	input: Input<R> = {},
): Promise<Result<ReplyOf<R>>> {
	return request(
		fillPattern(route.pattern, input.params),
		route.reply as z.ZodType<ReplyOf<R>>,
		route.method === "GET"
			? undefined
			: {
					method: route.method,
					body: route.method === "POST" ? (input.body ?? {}) : undefined,
				},
		// A sync moves whole workspaces, so the page cannot say how long is too long.
		route.pattern === webApi.syncWorkspace.pattern
			? undefined
			: AbortSignal.timeout(30_000),
	);
}
