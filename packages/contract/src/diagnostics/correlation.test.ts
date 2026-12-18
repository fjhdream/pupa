import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "../ids.ts";
import {
	railwayRequestIdHeader,
	railwayTraceIdHeader,
	requestIdHeader,
	traceIdHeader,
} from "../version.ts";
import {
	extractResponseCorrelation,
	parseEdgeRequestId,
	parseOtelTraceId,
	parseTraceparent,
} from "./correlation.ts";
import { encodeClipboardMarkdownKv16KB } from "./encode-text.ts";
import { redactDiagnosticBundle } from "./redact.ts";
import type { DiagnosticBundle } from "./types.ts";

test("parseOtelTraceId, parseTraceparent, and parseEdgeRequestId validate and normalize header values", () => {
	assert.equal(
		parseOtelTraceId(" 4BF92F3577B34DA6A3CE929D0E0E4736 "),
		"4bf92f3577b34da6a3ce929d0e0e4736",
	);
	assert.equal(parseOtelTraceId("00000000000000000000000000000000"), undefined);
	assert.equal(parseOtelTraceId("not-a-trace-id"), undefined);

	assert.deepEqual(
		parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"),
		{
			traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
			spanId: "00f067aa0ba902b7",
		},
	);
	assert.equal(
		parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01"),
		undefined,
	);
	assert.equal(parseTraceparent("malformed"), undefined);

	assert.equal(
		parseEdgeRequestId("cYMBh5RDRvq6azb6JH0Vcg"),
		"cYMBh5RDRvq6azb6JH0Vcg",
	);
	assert.equal(parseEdgeRequestId("bad header value!"), undefined);
	assert.equal(parseEdgeRequestId("a"), undefined);
});

test("extractResponseCorrelation extracts Pupa and Railway headers while dropping invalid values", () => {
	const traceId = newId.trace();
	const requestId = newId.request();
	const otelTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
	const edgeRequestId = "cYMBh5RDRvq6azb6JH0Vcg";

	const headers = new Headers({
		[traceIdHeader]: traceId,
		[requestIdHeader]: requestId,
		[railwayTraceIdHeader]: otelTraceId,
		[railwayRequestIdHeader]: edgeRequestId,
	});
	assert.deepEqual(extractResponseCorrelation(headers), {
		traceId,
		requestId,
		otelTraceId,
		edgeRequestId,
	});

	const bad = new Headers({
		[traceIdHeader]: "invalid",
		[requestIdHeader]: "invalid",
		[railwayTraceIdHeader]: "1234",
		[railwayRequestIdHeader]: "bad value\n",
	});
	assert.deepEqual(extractResponseCorrelation(bad), {});
});

test("redaction and clipboard diagnostic encoding preserve requestId, otelTraceId, and edgeRequestId", () => {
	const traceId = newId.trace();
	const requestId = newId.request();
	const otelTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
	const edgeRequestId = "cYMBh5RDRvq6azb6JH0Vcg";

	const bundle: DiagnosticBundle = {
		schemaVersion: "1.0",
		generatedAt: "2026-12-18T06:45:00.000Z",
		redactionVersion: "pupa.redacted.v1",
		surface: "web",
		runtime: {
			appVersion: "web",
			contractWeb: "4.2.0",
			contractMachine: "2.4.0",
			os: "macOS",
			engine: "Chrome",
		},
		causal: {
			traceId,
			requestId,
			otelTraceId,
			edgeRequestId,
		},
		fault: {
			kind: "http",
			visibility: "ui-visible",
			faultClass: "system",
			route: "/api/deliveries",
			method: "GET",
			httpStatus: 500,
			code: "internal",
			surfaceMessage: "Internal server error",
			primarySlice: "http",
		},
		slices: {},
		ringStats: {
			alertCapacity: 64,
			routineCapacity: 192,
			totalRecorded: 1,
			droppedByOverflow: 0,
			collapsedByRateLimit: 0,
		},
		events: [
			{
				at: "2026-12-18T06:45:00.000Z",
				monoMs: 100,
				level: "error",
				domain: "http",
				event: "http.api_error",
				traceId,
				fields: {
					requestId,
					otelTraceId,
					edgeRequestId,
					status: 500,
				},
			},
		],
	};

	const redacted = redactDiagnosticBundle(bundle);
	assert.equal(redacted.causal.requestId, requestId);
	assert.equal(redacted.causal.otelTraceId, otelTraceId);
	assert.equal(redacted.causal.edgeRequestId, edgeRequestId);

	const encoded = encodeClipboardMarkdownKv16KB(redacted);
	assert.ok(encoded.includes(`traceId=${traceId}`));
	assert.ok(encoded.includes(`requestId=${requestId}`));
	assert.ok(encoded.includes(`otelTraceId=${otelTraceId}`));
	assert.ok(encoded.includes(`edgeRequestId=${edgeRequestId}`));
});
