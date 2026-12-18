import { isSpanContextValid, SpanStatusCode, trace } from "@opentelemetry/api";
import type { ActiveOtelContext } from "../runtime/diagnostics/index.ts";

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
		span.recordException(error);
		span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
		return;
	}
	const message = String(error);
	span.recordException(message);
	span.setStatus({ code: SpanStatusCode.ERROR, message });
}
