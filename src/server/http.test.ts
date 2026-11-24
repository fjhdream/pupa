import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { createStreamSlots, type StreamControl, streamFrames } from "./http.ts";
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
