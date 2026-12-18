import assert from "node:assert/strict";
import { test } from "node:test";
import { newId, RequestId, TraceId } from "../../packages/contract/src/ids.ts";
import {
	registerOtelContextReader,
	runWithExplicitTrace,
	runWithRequestTrace,
} from "./diagnostics/index.ts";
import { createLogger } from "./log.ts";

const captureLog = () => {
	const entries: Record<string, unknown>[] = [];
	const log = createLogger((line) => {
		entries.push(JSON.parse(line) as Record<string, unknown>);
	});
	return { entries, log };
};

test("logger emits NDJSON with standard fields and omits trace outside request context", () => {
	const { entries, log } = captureLog();
	log.info("server.boot", { port: 3000 });
	log.warn("server.slow", { ms: 250 });

	assert.equal(entries.length, 2);
	assert.equal(entries[0]?.level, "info");
	assert.equal(entries[0]?.event, "server.boot");
	assert.equal(entries[0]?.message, "server.boot");
	assert.equal(entries[0]?.port, 3000);
	assert.equal(typeof entries[0]?.at, "string");
	assert.equal("traceId" in (entries[0] ?? {}), false);
	assert.equal("requestId" in (entries[0] ?? {}), false);
	assert.equal(entries[1]?.level, "warn");
});

test("logger attaches Railway edgeRequestId, otelTraceId, spanId, and allows explicit message", async (t) => {
	const { entries, log } = captureLog();
	const incoming = TraceId.parse("trc_log_otel_0001");
	const otelTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
	const spanId = "00f067aa0ba902b7";
	const edgeRequestId = "cYMBh5RDRvq6azb6JH0Vcg";

	t.after(() => registerOtelContextReader(undefined));
	registerOtelContextReader(() => ({ traceId: otelTraceId, spanId }));

	await runWithRequestTrace(
		new Request("http://127.0.0.1/api/deliveries"),
		{
			incomingTraceId: incoming,
			edgeRequestId,
			route: "/api/deliveries",
			method: "GET",
		},
		async (ctx) => {
			log.info("http.request", {
				message: `GET /api/deliveries 200 12.3ms [${ctx.requestId}]`,
				status: 200,
			});
			assert.equal(entries[0]?.traceId, ctx.traceId);
			assert.equal(entries[0]?.requestId, ctx.requestId);
			assert.equal(entries[0]?.edgeRequestId, edgeRequestId);
			assert.equal(entries[0]?.otelTraceId, otelTraceId);
			assert.equal(entries[0]?.spanId, spanId);
			assert.equal(
				entries[0]?.message,
				`GET /api/deliveries 200 12.3ms [${ctx.requestId}]`,
			);
		},
	);
});

test("logger auto-attaches traceId and requestId from active trace context unless explicitly overridden", async () => {
	const { entries, log } = captureLog();
	const incoming = TraceId.parse("trc_log_test_0001");
	const overrideTrace = TraceId.parse("trc_override_0002");
	const overrideReq = RequestId.parse("req_override_02");

	await runWithRequestTrace(
		new Request("http://127.0.0.1/api/session"),
		{ incomingTraceId: incoming, route: "/api/session", method: "GET" },
		async (ctx) => {
			log.info("req.auto");
			log.info("req.undefined_keeps_ctx", {
				traceId: undefined,
				requestId: undefined,
			});
			log.info("req.override", {
				traceId: overrideTrace,
				requestId: overrideReq,
			});
			assert.equal(entries[0]?.traceId, ctx.traceId);
			assert.equal(entries[0]?.requestId, ctx.requestId);
			assert.equal(entries[1]?.traceId, ctx.traceId);
			assert.equal(entries[1]?.requestId, ctx.requestId);
			assert.equal(entries[2]?.traceId, overrideTrace);
			assert.equal(entries[2]?.requestId, overrideReq);
		},
	);

	const explicitTrace = newId.trace();
	runWithExplicitTrace(explicitTrace, () => {
		log.warn("bg.job", { ok: true });
	});
	assert.equal(entries[3]?.traceId, explicitTrace);
	assert.equal(RequestId.safeParse(entries[3]?.requestId).success, true);
});

test("logger handles circular objects, shared DAG references, BigInt, and throwing getters without crashing", () => {
	const { entries, log } = captureLog();
	const cyclic: Record<string, unknown> = { label: "root" };
	cyclic.self = cyclic;

	const shared = { id: 42 };
	const hostile: Record<string, unknown> = {};
	Object.defineProperty(hostile, "boom", {
		enumerable: true,
		get() {
			throw new Error("getter exploded");
		},
	});

	log.error("edge.objects", {
		cyclic,
		first: shared,
		second: shared,
		count: 9007199254740993n,
		hostile,
		when: new Date("2026-12-11T00:00:00.000Z"),
		items: new Set(["a", "b"]),
		map: new Map([["k", "v"]]),
	});

	const entry = entries[0] as Record<string, unknown>;
	assert.deepEqual(entry.cyclic, { label: "root", self: "[Circular]" });
	assert.deepEqual(entry.first, { id: 42 });
	assert.deepEqual(entry.second, { id: 42 });
	assert.equal(entry.count, "9007199254740993");
	assert.deepEqual(entry.hostile, { boom: "[UnreadableProperty]" });
	assert.equal(entry.when, "2026-12-11T00:00:00.000Z");
	assert.deepEqual(entry.items, ["a", "b"]);
	assert.deepEqual(entry.map, { k: "v" });
});

test("logger serializes Error with name, message, code, cause chain, circular cause, and app-first trimmed stack", () => {
	const { entries, log } = captureLog();
	const rootCause = Object.assign(new Error("socket closed"), {
		code: "ECONNRESET",
	});
	const outer = Object.assign(new Error("query failed", { cause: rootCause }), {
		code: "57P01",
	});
	const vendorFrames = Array.from(
		{ length: 60 },
		(_, idx) =>
			`    at vendorStep${idx} (/repo/node_modules/pg-pool/index.js:${idx + 1}:12)`,
	);
	outer.stack = [
		"Error: query failed",
		...vendorFrames,
		"    at handleDelivery (/repo/src/server/modules/rooms/routes/deliveries.ts:42:9)",
		"    at dispatch (/repo/src/server/app.ts:500:5)",
	].join("\n");

	const circularErr = new Error("self cause");
	(circularErr as { cause?: unknown }).cause = circularErr;

	log.error("db.failed", { error: outer });
	log.error("err.cycle", { error: circularErr });

	const serialized = entries[0]?.error as Record<string, unknown>;
	assert.equal(serialized.name, "Error");
	assert.equal(serialized.message, "query failed");
	assert.equal(serialized.code, "57P01");
	assert.equal(typeof serialized.stack, "string");
	const stack = serialized.stack as string;
	assert.ok(stack.length <= 2048, `stack length was ${stack.length}`);
	assert.ok(stack.includes("deliveries.ts:42:9"));
	assert.ok(stack.includes("app.ts:500:5"));

	const cause = serialized.cause as Record<string, unknown>;
	assert.equal(cause.name, "Error");
	assert.equal(cause.message, "socket closed");
	assert.equal(cause.code, "ECONNRESET");

	const cycSerialized = entries[1]?.error as Record<string, unknown>;
	assert.equal(cycSerialized.name, "Error");
	assert.equal(cycSerialized.message, "self cause");
	assert.equal(cycSerialized.cause, "[Circular]");
});
