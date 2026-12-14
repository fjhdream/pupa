import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { ApiError } from "../../packages/contract/src/errors.ts";
import { RequestId, TraceId } from "../../packages/contract/src/ids.ts";
import {
	requestIdHeader,
	traceIdHeader,
} from "../../packages/contract/src/version.ts";
import { runWithRequestTrace } from "../runtime/diagnostics/index.ts";
import { createLogger } from "../runtime/log.ts";
import {
	createStreamSlots,
	fail,
	type StreamAbortReason,
	type StreamControl,
	streamFrames,
} from "./http.ts";
import { eventually } from "./testing.ts";

test("stream slots are limited per session, per account and in total, and each is given back once", () => {
	const slots = createStreamSlots({
		total: 4,
		each: { session: 2, account: 3 },
	});
	const first = slots.take({ session: "s1", account: "ana" });
	const second = slots.take({ session: "s1", account: "ana" });
	assert.ok(first && second);
	assert.equal(slots.take({ session: "s1", account: "ana" }), undefined);
	assert.ok(slots.take({ session: "s2", account: "ana" }));
	assert.equal(slots.take({ session: "s3", account: "ana" }), undefined);
	assert.ok(slots.take({ session: "s4", account: "bo" }));
	assert.equal(slots.take({ session: "s5", account: "cy" }), undefined);

	first();
	first();

	assert.equal(slots.open(), 3);
	assert.ok(slots.take({ session: "s3", account: "ana" }));
	assert.equal(slots.take({ session: "s5", account: "cy" }), undefined);
	second();
	assert.ok(slots.take({ session: "s5", account: "cy" }));
});

test("grouped replay preserves SSE boundaries and precedes live events", async () => {
	const app = new Hono();
	app.get("/", (c) =>
		streamFrames(
			c,
			{
				closing: new AbortController().signal,
				heartbeatMs: 10000,
				alive: () => true,
			},
			({ push, end }) => {
				push({ id: "4", data: "live" });
				end();
				return {
					replay: [
						{ event: "history", data: "3" },
						{ id: "1", data: "first" },
						{ id: "2", data: "second" },
						{ id: "3", data: "third\r\n\nid: fake" },
					],
					detach: () => {},
				};
			},
		),
	);
	const response = await app.request("/");
	const chunks = await Array.fromAsync(response.body ?? []);
	assert.equal(chunks.length, 4);
	assert.equal(
		Buffer.concat(chunks).toString(),
		"event: history\ndata: 3\n\ndata: first\nid: 1\n\ndata: second\nid: 2\n\n" +
			"data: third\ndata: \ndata: id: fake\nid: 3\n\ndata: live\nid: 4\n\n",
	);
});

test("a stream gives back its slot however it closes", async (t) => {
	const closing = new AbortController();
	const slots = createStreamSlots({ total: 10, each: { session: 10 } });
	const controls: StreamControl[] = [];
	let alive = true;
	const app = new Hono();
	app.get("/", (c) => {
		const release = slots.take({ session: "ana" });
		assert.ok(release);
		return streamFrames(
			c,
			{ closing: closing.signal, heartbeatMs: 5, alive: () => alive, release },
			(control) => {
				controls.push(control);
				return { replay: [{ data: "hello" }], detach: () => {} };
			},
		);
	});
	t.after(() => closing.abort());
	const closes = async (how: string, close: () => unknown) => {
		const before = slots.open();
		await close();
		await eventually(() => slots.open() === before - 1, `${how} frees it`);
	};

	const reader = await app.request("/");
	await closes("the client going away", () => reader.body?.cancel());
	await app.request("/");
	await closes("an abort, as at logout", () => controls[1]?.abort());
	await app.request("/");
	await closes("the end of the feed", () => controls[2]?.end());
	await app.request("/");
	await closes("a failed heartbeat", () => {
		alive = false;
	});
	alive = true;
	await app.request("/");
	await closes("the server shutting down", () => closing.abort());
	assert.equal(slots.open(), 0);
});

test("fail includes traceId and requestId in headers and ApiError body when trace context is active", async () => {
	const app = new Hono();
	const expectedTrace = TraceId.parse("trc_http_fail_00001");
	app.get("/traced", (c) =>
		runWithRequestTrace(
			c.req.raw,
			{ incomingTraceId: expectedTrace, route: "/traced", method: "GET" },
			async () => fail(c, 503, "internal", "storage down"),
		),
	);
	app.get("/untraced", (c) => fail(c, 400, "invalid_request", "bad input"));

	const tracedRes = await app.request("/traced");
	assert.equal(tracedRes.status, 503);
	const headerTrace = tracedRes.headers.get(traceIdHeader);
	const headerReq = tracedRes.headers.get(requestIdHeader);
	assert.equal(headerTrace, expectedTrace);
	assert.equal(RequestId.safeParse(headerReq).success, true);
	const tracedBody = ApiError.parse(await tracedRes.json());
	assert.equal(tracedBody.error.traceId, expectedTrace);
	assert.equal(tracedBody.error.requestId, headerReq);

	const untracedRes = await app.request("/untraced");
	assert.equal(untracedRes.status, 400);
	assert.equal(untracedRes.headers.get(traceIdHeader), null);
	const untracedBody = ApiError.parse(await untracedRes.json());
	assert.equal(untracedBody.error.traceId, undefined);
	assert.equal(untracedBody.error.requestId, undefined);
});

test("streamFrames reports backpressure, heartbeat, and closing abort reasons once", async (t) => {
	const reasons: StreamAbortReason[] = [];
	const logged: Record<string, unknown>[] = [];
	const log = createLogger((line) => {
		logged.push(JSON.parse(line) as Record<string, unknown>);
	});
	const closing = new AbortController();
	t.after(() => closing.abort());

	const controls: StreamControl[] = [];
	let alive = true;
	const app = new Hono();
	app.get("/", (c) =>
		streamFrames(
			c,
			{
				closing: closing.signal,
				heartbeatMs: 5,
				alive: () => alive,
				onAbortReason: (reason) => reasons.push(reason),
				log,
			},
			(control) => {
				controls.push(control);
				return { replay: [], detach: () => {} };
			},
		),
	);

	await app.request("/");
	for (let i = 0; i <= 2001; i += 1) {
		controls[0]?.push({ data: String(i) });
	}
	await eventually(
		() => reasons.length === 1,
		"backpressure abort reason fires",
	);
	assert.deepEqual(reasons, ["backpressure"]);
	assert.equal(logged[0]?.event, "stream.aborted");
	assert.equal(logged[0]?.level, "warn");
	assert.equal(logged[0]?.reason, "backpressure");

	await app.request("/");
	alive = false;
	await eventually(() => reasons.length === 2, "heartbeat abort reason fires");
	assert.deepEqual(reasons, ["backpressure", "heartbeat"]);
	alive = true;

	await app.request("/");
	closing.abort();
	await eventually(() => reasons.length === 3, "closing abort reason fires");
	assert.deepEqual(reasons, ["backpressure", "heartbeat", "closing"]);
});
