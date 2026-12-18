import assert from "node:assert/strict";
import { test } from "node:test";
import { RequestId, TraceId } from "../../packages/contract/src/ids.ts";
import {
	railwayRequestIdHeader,
	requestIdHeader,
	traceIdHeader,
} from "../../packages/contract/src/version.ts";
import { paths } from "../../packages/contract/src/web-api.ts";
import { isTelemetryEnabled } from "./instrumentation.ts";
import { setUpAdmin, startPupa } from "./testing.ts";

test("isTelemetryEnabled activates only when OTel endpoint or exporter is configured", () => {
	assert.equal(isTelemetryEnabled({}), false);
	assert.equal(
		isTelemetryEnabled({
			OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
		}),
		true,
	);
	assert.equal(
		isTelemetryEnabled({
			OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://127.0.0.1:4318/v1/traces",
		}),
		true,
	);
	assert.equal(isTelemetryEnabled({ OTEL_TRACES_EXPORTER: "console" }), true);
	assert.equal(
		isTelemetryEnabled({
			OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
			OTEL_TRACES_EXPORTER: "none",
		}),
		false,
	);
	assert.equal(
		isTelemetryEnabled({
			OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
			OTEL_SDK_DISABLED: "true",
		}),
		false,
	);
});

test("API requests emit structured http.request logs with requestId, traceId, Railway edgeRequestId, and traceparent otelTraceId", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);

	const sentTrace = TraceId.parse("trc_obs_req_log_001");
	const otelTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
	const edgeRequestId = "cYMBh5RDRvq6azb6JH0Vcg";

	const res = await ana.client.get(paths.deliveries, {
		[traceIdHeader]: sentTrace,
		[railwayRequestIdHeader]: edgeRequestId,
		traceparent: `00-${otelTraceId}-00f067aa0ba902b7-01`,
	});
	assert.equal(res.status, 200);
	const requestId = res.headers.get(requestIdHeader);
	assert.equal(RequestId.safeParse(requestId).success, true);

	const reqLog = pupa.logged.find(
		(entry) => entry.event === "http.request" && entry.requestId === requestId,
	);
	assert.ok(reqLog !== undefined, "expected http.request log entry");
	assert.equal(reqLog.level, "info");
	assert.equal(reqLog.traceId, sentTrace);
	assert.equal(reqLog.requestId, requestId);
	assert.equal(reqLog.edgeRequestId, edgeRequestId);
	assert.equal(reqLog.otelTraceId, otelTraceId);
	assert.equal(reqLog.method, "GET");
	assert.equal(reqLog.path, "/api/deliveries");
	assert.equal(reqLog.status, 200);
	assert.equal(typeof reqLog.durationMs, "number");
	assert.equal(typeof reqLog.message, "string");
	assert.ok(String(reqLog.message).includes(`[${requestId}]`));

	const missRes = await ana.client.get("/api/does-not-exist", {
		[traceIdHeader]: sentTrace,
	});
	assert.equal(missRes.status, 404);
	const missReqId = missRes.headers.get(requestIdHeader);
	const missLog = pupa.logged.find(
		(entry) => entry.event === "http.request" && entry.requestId === missReqId,
	);
	assert.ok(missLog !== undefined);
	assert.equal(missLog.level, "warn");
	assert.equal(missLog.status, 404);
});
