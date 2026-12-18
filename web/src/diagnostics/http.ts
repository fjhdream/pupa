import {
	extractResponseCorrelation,
	type ResponseCorrelation,
} from "@pupa/contract/diagnostics/index.ts";
import type {
	CausalContext,
	DiagnosticFault,
} from "@pupa/contract/diagnostics/types.ts";
import {
	type ApiErrorCode,
	isExpectedValidationError,
} from "@pupa/contract/errors.ts";
import type { RequestId, TraceId } from "@pupa/contract/ids.ts";
import {
	getDiagnosticAccountEpoch,
	recordHttpCorrelation,
	webDiagnostics,
} from "./hub.ts";

export type ClientErrorMeta = {
	traceId?: TraceId;
	requestId?: RequestId;
	otelTraceId?: string;
	edgeRequestId?: string;
	rawCode?: string;
	httpStatus?: number;
	serverTiming?: string;
	route?: string;
	method?: string;
	stage?: string;
};

export type ClientError =
	| ({ kind: "api"; code: ApiErrorCode; message: string } & ClientErrorMeta)
	| ({ kind: "network"; cause?: unknown } & ClientErrorMeta)
	| ({ kind: "unrecognized"; message: string } & ClientErrorMeta)
	| ({ kind: "unexpected"; status: number } & ClientErrorMeta);

export const domainOfRoute = (
	route: string | undefined,
	stage: string | undefined,
): "http" | "workspaces" | "images" =>
	route?.includes("/workspaces")
		? "workspaces"
		: route?.includes("/images") || stage === "direct_put"
			? "images"
			: "http";

export const recordClientError = (
	error: ClientError,
	extra?: Record<string, unknown>,
	epoch?: number,
): void => {
	if (epoch !== undefined && epoch !== getDiagnosticAccountEpoch()) return;
	const includeEdgeIds = error.requestId === undefined;
	const fields: Record<string, unknown> = {
		method: error.method,
		route: error.route,
		status: error.kind === "unexpected" ? error.status : error.httpStatus,
		requestId: error.requestId,
		...(includeEdgeIds
			? {
					otelTraceId: error.otelTraceId,
					edgeRequestId: error.edgeRequestId,
				}
			: {}),
		serverTiming: error.serverTiming,
		stage: error.stage,
		...extra,
	};
	let level: "info" | "error" = "error";
	let event =
		extra?.schemaMismatch === true
			? "http.schema_mismatch"
			: "http.unexpected_response";
	if (error.kind === "api") {
		if (
			isExpectedValidationError(error.code, error.httpStatus) ||
			error.code === "unauthenticated"
		) {
			level = "info";
		}
		event = "http.api_error";
		fields.code = error.code;
		fields.message = error.message;
	} else if (error.kind === "network") {
		event = "http.network_error";
		fields.error = error.cause;
	} else if (error.kind === "unrecognized") {
		event = "http.unrecognized_error";
		fields.rawCode = error.rawCode;
		fields.message = error.message;
	}
	for (const k of Object.keys(fields)) {
		if (fields[k] === undefined) delete fields[k];
	}
	webDiagnostics.recordEvent({
		level,
		domain: domainOfRoute(error.route, error.stage),
		event,
		traceId: error.traceId,
		fields,
	});
};

export const buildHttpFault = (
	error: ClientError,
	context: {
		uiMessageShown?: string;
		primarySlice?: "http" | "workspaces" | "images";
	} = {},
): DiagnosticFault => {
	const faultClass =
		error.kind === "api" &&
		isExpectedValidationError(error.code, error.httpStatus)
			? ("expected-validation" as const)
			: ("system" as const);
	const httpStatus =
		error.kind === "unexpected" ? error.status : error.httpStatus;
	const [code, surfaceMessage] =
		error.kind === "api"
			? [error.code, error.message || error.code]
			: error.kind === "network"
				? [
						"network_error",
						error.stage
							? `Network failure during ${error.stage}`
							: "Network request failed",
					]
				: error.kind === "unrecognized"
					? [error.rawCode ?? "unrecognized_api_error", error.message]
					: [
							error.stage ? `unexpected_${error.stage}` : "unexpected_response",
							`Unexpected HTTP ${error.status} response`,
						];
	return {
		kind: "http",
		visibility: "ui-visible",
		faultClass,
		route: error.route ?? "unknown",
		method: error.method ?? "GET",
		primarySlice:
			context.primarySlice ?? domainOfRoute(error.route, error.stage),
		code,
		surfaceMessage,
		...(httpStatus !== undefined ? { httpStatus } : {}),
		...(context.uiMessageShown !== undefined
			? { uiMessageShown: context.uiMessageShown }
			: {}),
		...(error.kind === "network" && error.cause !== undefined
			? { error: error.cause }
			: {}),
	};
};

export function captureResponseCorrelation(
	response: Response,
	fallbackTraceId: TraceId,
	method: string,
	route: string,
	epoch?: number,
): ResponseCorrelation & { traceId: TraceId } {
	const corr = extractResponseCorrelation(response.headers);
	const resolved = {
		...corr,
		traceId: corr.traceId ?? fallbackTraceId,
	};
	recordHttpCorrelation(
		{ ...resolved, method, route, status: response.status },
		epoch,
	);
	return resolved;
}

export const causalFromClientError = (
	error: ClientError,
): Partial<CausalContext> | undefined => {
	const includeEdgeIds = error.requestId === undefined;
	return error.traceId ||
		error.requestId ||
		(includeEdgeIds && (error.otelTraceId || error.edgeRequestId))
		? {
				...(error.traceId ? { traceId: error.traceId } : {}),
				...(error.requestId ? { requestId: error.requestId } : {}),
				...(includeEdgeIds && error.otelTraceId
					? { otelTraceId: error.otelTraceId }
					: {}),
				...(includeEdgeIds && error.edgeRequestId
					? { edgeRequestId: error.edgeRequestId }
					: {}),
			}
		: undefined;
};
