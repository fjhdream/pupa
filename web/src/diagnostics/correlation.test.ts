import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@pupa/contract/ids.ts";
import {
	railwayRequestIdHeader,
	railwayTraceIdHeader,
	requestIdHeader,
	traceIdHeader,
} from "@pupa/contract/version.ts";
import {
	captureResponseCorrelation,
	causalFromClientError,
	recordClientError,
} from "./http.ts";
import {
	buildManualDiagnosticFault,
	getDiagnosticAccountEpoch,
	resetAccountDiagnostics,
	webDiagnostics,
} from "./hub.ts";

test("captureResponseCorrelation keeps manual snapshots concise with requestId and falls back to edge IDs when requestId is absent", () => {
	resetAccountDiagnostics();
	const epoch = getDiagnosticAccountEpoch();
	const traceId = newId.trace();
	const requestId = newId.request();
	const otelTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
	const edgeRequestId = "cYMBh5RDRvq6azb6JH0Vcg";

	const response = new Response("{}", {
		status: 200,
		headers: {
			[traceIdHeader]: traceId,
			[requestIdHeader]: requestId,
			[railwayTraceIdHeader]: otelTraceId,
			[railwayRequestIdHeader]: edgeRequestId,
		},
	});

	const corr = captureResponseCorrelation(
		response,
		newId.trace(),
		"GET",
		"/api/invites/inv_0123456789abcdef0123456789abcdef0123456789a",
		epoch,
	);
	assert.equal(corr.traceId, traceId);
	assert.equal(corr.requestId, requestId);

	const manual = buildManualDiagnosticFault();
	assert.equal(manual.fault.visibility, "manual-capture");
	assert.equal(manual.causal?.traceId, traceId);
	assert.equal(manual.causal?.requestId, requestId);
	assert.equal(manual.causal?.otelTraceId, undefined);
	assert.equal(manual.causal?.edgeRequestId, undefined);

	const snap = webDiagnostics.captureSync({
		fault: manual.fault,
		causal: manual.causal,
	});
	const lastHttp = snap.redacted.slices.ui_runtime?.lastHttp as
		| Record<string, unknown>
		| undefined;
	assert.equal(lastHttp?.requestId, requestId);
	assert.equal(lastHttp?.otelTraceId, undefined);
	assert.equal(lastHttp?.edgeRequestId, undefined);
	assert.equal(lastHttp?.route, "/api/invites/inv_[REDACTED]");

	// Edge-only 502 without x-pupa-request-id keeps Railway edge IDs as fallback.
	const edge502 = new Response("Bad Gateway", {
		status: 502,
		headers: {
			[railwayTraceIdHeader]: otelTraceId,
			[railwayRequestIdHeader]: edgeRequestId,
		},
	});
	const edgeFallbackTrace = newId.trace();
	captureResponseCorrelation(
		edge502,
		edgeFallbackTrace,
		"GET",
		"/api/deliveries",
		epoch,
	);
	const edgeManual = buildManualDiagnosticFault();
	assert.equal(edgeManual.causal?.traceId, edgeFallbackTrace);
	assert.equal(edgeManual.causal?.requestId, undefined);
	assert.equal(edgeManual.causal?.otelTraceId, otelTraceId);
	assert.equal(edgeManual.causal?.edgeRequestId, edgeRequestId);

	resetAccountDiagnostics();
	const cleared = buildManualDiagnosticFault();
	assert.equal(cleared.causal, undefined);
});

test("recordClientError and causalFromClientError omit edge IDs when requestId is present and retain them when absent", () => {
	resetAccountDiagnostics();
	const traceId = newId.trace();
	const requestId = newId.request();
	const otelTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
	const edgeRequestId = "cYMBh5RDRvq6azb6JH0Vcg";

	const appErr = {
		kind: "api" as const,
		code: "internal" as const,
		message: "Boom",
		httpStatus: 500,
		route: "/api/deliveries",
		method: "POST",
		traceId,
		requestId,
		otelTraceId,
		edgeRequestId,
	};
	assert.deepEqual(causalFromClientError(appErr), {
		traceId,
		requestId,
	});

	recordClientError(appErr);
	const manual = buildManualDiagnosticFault();
	assert.equal(manual.fault.visibility, "silent");
	assert.equal(manual.causal?.traceId, traceId);
	assert.equal(manual.causal?.requestId, requestId);
	assert.equal(manual.causal?.otelTraceId, undefined);
	assert.equal(manual.causal?.edgeRequestId, undefined);

	resetAccountDiagnostics();
	const edgeErr = {
		kind: "unexpected" as const,
		status: 502,
		httpStatus: 502,
		route: "/api/deliveries",
		method: "GET",
		traceId,
		otelTraceId,
		edgeRequestId,
	};
	assert.deepEqual(causalFromClientError(edgeErr), {
		traceId,
		otelTraceId,
		edgeRequestId,
	});
	recordClientError(edgeErr);
	const edgeManual = buildManualDiagnosticFault();
	assert.equal(edgeManual.causal?.traceId, traceId);
	assert.equal(edgeManual.causal?.requestId, undefined);
	assert.equal(edgeManual.causal?.otelTraceId, otelTraceId);
	assert.equal(edgeManual.causal?.edgeRequestId, edgeRequestId);

	resetAccountDiagnostics();
});
