import { RequestId, TraceId } from "../ids.ts";
import {
	railwayRequestIdHeader,
	railwayTraceIdHeader,
	requestIdHeader,
	traceIdHeader,
} from "../version.ts";

const OTEL_TRACE_ID_RE = /^[0-9a-f]{32}$/i;
const ALL_ZERO_TRACE_ID = "00000000000000000000000000000000";
const ALL_ZERO_SPAN_ID = "0000000000000000";
const TRACEPARENT_RE =
	/^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i;
const EDGE_REQUEST_ID_RE = /^[A-Za-z0-9._-]{4,128}$/;

export function parseOtelTraceId(
	raw: string | null | undefined,
): string | undefined {
	if (raw === null || raw === undefined) return undefined;
	const trimmed = raw.trim().toLowerCase();
	if (!OTEL_TRACE_ID_RE.test(trimmed) || trimmed === ALL_ZERO_TRACE_ID) {
		return undefined;
	}
	return trimmed;
}

export function parseTraceparent(
	raw: string | null | undefined,
): { traceId: string; spanId: string } | undefined {
	if (raw === null || raw === undefined) return undefined;
	const match = TRACEPARENT_RE.exec(raw.trim());
	if (match === null) return undefined;
	const traceId = parseOtelTraceId(match[1]);
	const spanId = match[2]?.toLowerCase();
	if (
		traceId === undefined ||
		spanId === undefined ||
		spanId === ALL_ZERO_SPAN_ID
	) {
		return undefined;
	}
	return { traceId, spanId };
}

export function parseEdgeRequestId(
	raw: string | null | undefined,
): string | undefined {
	if (raw === null || raw === undefined) return undefined;
	const trimmed = raw.trim();
	return EDGE_REQUEST_ID_RE.test(trimmed) ? trimmed : undefined;
}

export type ResponseCorrelation = Readonly<{
	traceId?: TraceId;
	requestId?: RequestId;
	otelTraceId?: string;
	edgeRequestId?: string;
}>;

interface HeaderGetter {
	get(name: string): string | null;
}

export function extractResponseCorrelation(
	headers: HeaderGetter,
): ResponseCorrelation {
	const rawTrace = headers.get(traceIdHeader)?.trim();
	const parsedTrace =
		rawTrace !== undefined && rawTrace !== ""
			? TraceId.safeParse(rawTrace)
			: undefined;
	const rawReq = headers.get(requestIdHeader)?.trim();
	const parsedReq =
		rawReq !== undefined && rawReq !== ""
			? RequestId.safeParse(rawReq)
			: undefined;
	const otelTraceId = parseOtelTraceId(headers.get(railwayTraceIdHeader));
	const edgeRequestId = parseEdgeRequestId(headers.get(railwayRequestIdHeader));
	return {
		...(parsedTrace?.success ? { traceId: parsedTrace.data } : {}),
		...(parsedReq?.success ? { requestId: parsedReq.data } : {}),
		...(otelTraceId !== undefined ? { otelTraceId } : {}),
		...(edgeRequestId !== undefined ? { edgeRequestId } : {}),
	};
}
