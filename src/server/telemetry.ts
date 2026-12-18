import type { IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";
import {
	type Attributes,
	isSpanContextValid,
	SpanStatusCode,
	trace,
} from "@opentelemetry/api";
import { scrubText } from "../../packages/contract/src/diagnostics/index.ts";
import type { ActiveOtelContext } from "../runtime/diagnostics/index.ts";

const SECRET_PATH_SEGMENT_RE =
	/(\/(?:api\/(?:org-)?invites|invite|join|entry|object-transfer)\/)[^/?#]+/gi;

export interface UndiciSpanRequest {
	origin: string;
	path: string;
}

export function sanitizeSpanPath(rawPath: string): string {
	return scrubText(rawPath.replace(SECRET_PATH_SEGMENT_RE, "$1[REDACTED]"));
}

export function sanitizeSpanQuery(rawQuery: string): string {
	if (rawQuery === "") return "";
	const hasPrefix = rawQuery.startsWith("?");
	const scrubbed = scrubText(hasPrefix ? rawQuery : `?${rawQuery}`);
	return hasPrefix ? scrubbed : scrubbed.replace(/^\?/, "");
}

export function sanitizeSpanUrl(rawUrl: string): string {
	try {
		const parsed = new URL(rawUrl);
		const safePath = sanitizeSpanPath(parsed.pathname);
		const safeQuery = parsed.search
			? sanitizeSpanQuery(parsed.search.slice(1))
			: "";
		const safeHash = parsed.hash ? scrubText(parsed.hash) : "";
		const origin = `${parsed.protocol}//${parsed.host}`;
		return scrubText(
			`${origin}${safePath}${safeQuery ? `?${safeQuery}` : ""}${safeHash}`,
		);
	} catch {
		return sanitizeSpanPath(rawUrl);
	}
}

export function sanitizedIncomingHttpSpanAttributes(
	request: Pick<IncomingMessage, "url">,
): Attributes {
	const raw = request.url ?? "/";
	try {
		const parsed = new URL(raw, "http://localhost");
		const attrs: Attributes = {
			"url.path": sanitizeSpanPath(parsed.pathname),
		};
		if (parsed.search) {
			attrs["url.query"] = sanitizeSpanQuery(parsed.search.slice(1));
		}
		return attrs;
	} catch {
		return { "url.path": sanitizeSpanPath(raw) };
	}
}

export function sanitizedOutgoingHttpSpanAttributes(
	request: RequestOptions,
): Attributes {
	const protocol = request.protocol ?? "http:";
	const host =
		request.host ??
		(request.hostname !== undefined
			? request.port !== undefined
				? `${request.hostname}:${request.port}`
				: request.hostname
			: "localhost");
	const rawPath = request.path ?? "/";
	return {
		"url.full": sanitizeSpanUrl(`${protocol}//${host}${rawPath}`),
	};
}

export function sanitizedUndiciSpanAttributes(
	request: UndiciSpanRequest,
): Attributes {
	try {
		const parsed = new URL(request.path, request.origin);
		const safePath = sanitizeSpanPath(parsed.pathname);
		const safeQuery = parsed.search
			? sanitizeSpanQuery(parsed.search.slice(1))
			: "";
		const attrs: Attributes = {
			"url.full": sanitizeSpanUrl(parsed.toString()),
			"url.path": safePath,
		};
		if (parsed.search) {
			attrs["url.query"] = safeQuery;
		}
		return attrs;
	} catch {
		return {
			"url.full": sanitizeSpanUrl(`${request.origin}${request.path}`),
			"url.path": sanitizeSpanPath(request.path),
		};
	}
}

export function readActiveOtelContext(): ActiveOtelContext | undefined {
	const span = trace.getActiveSpan();
	if (span === undefined) return undefined;
	const ctx = span.spanContext();
	if (!isSpanContextValid(ctx)) return undefined;
	return { traceId: ctx.traceId, spanId: ctx.spanId };
}

export function annotateRequestSpan(meta: {
	traceId: string;
	requestId: string;
	edgeRequestId?: string;
}): void {
	const span = trace.getActiveSpan();
	if (span === undefined) return;
	span.setAttribute("pupa.trace_id", meta.traceId);
	span.setAttribute("pupa.request_id", meta.requestId);
	if (meta.edgeRequestId !== undefined) {
		span.setAttribute("pupa.edge_request_id", meta.edgeRequestId);
	}
}

export function annotateRequestRoute(
	method: string,
	route: string | undefined,
): void {
	if (route === undefined || route === "*" || route === "/api/*") return;
	const span = trace.getActiveSpan();
	if (span === undefined) return;
	span.setAttribute("http.route", route);
	span.updateName(`${method} ${route}`);
}

export function recordSpanError(error: unknown): void {
	const span = trace.getActiveSpan();
	if (span === undefined) return;
	if (error instanceof Error) {
		const safeMessage = scrubText(error.message);
		const safeStack =
			error.stack === undefined ? undefined : scrubText(error.stack);
		span.recordException({
			name: error.name,
			message: safeMessage,
			...(safeStack === undefined ? {} : { stack: safeStack }),
		});
		span.setStatus({ code: SpanStatusCode.ERROR, message: safeMessage });
		return;
	}
	const message = scrubText(String(error));
	span.recordException(message);
	span.setStatus({ code: SpanStatusCode.ERROR, message });
}
