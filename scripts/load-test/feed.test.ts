import assert from "node:assert/strict";
import { once } from "node:events";
import { Agent, createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createFeed, stampOf } from "./feed.ts";
import { createHistogram } from "./histogram.ts";

const timing = (agent = new Agent()) => ({
	agent,
	browserRetryMs: 50,
	now: () => performance.timeOrigin + performance.now(),
	latency: {
		message: createHistogram(),
		step: createHistogram(),
		reply: createHistogram(),
		burst: createHistogram(),
	},
	heartbeatGap: createHistogram(),
});

test("a feed counts gaps and repeats, and resumes with Last-Event-ID", async () => {
	const asked: { after: string | null; lastEventId: string | undefined }[] = [];
	const open: ServerResponse[] = [];
	const server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://localhost");
		asked.push({
			after: url.searchParams.get("after"),
			lastEventId: request.headers["last-event-id"] as string | undefined,
		});
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.flushHeaders();
		open.push(response);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;
	const clock = timing();
	const feed = createFeed(
		{ host: "127.0.0.1", port, deliveryId: "dlv_0000000000000000", cookie: "" },
		clock,
	);
	try {
		assert.equal(await feed.start(), 200);
		const first = open[0];
		assert.ok(first);
		const sent = performance.timeOrigin + performance.now();
		first.write(`data: {"seq":1,"body":"lt=${sent};"}\nid: 1\n\n`);
		first.write(": heartbeat\n\n");
		first.write('data: {"seq":3}\nid: 3\n\n');
		first.write('data: {"seq":3}\nid: 3\n\n');
		await sleep(50);
		assert.equal(feed.counters.received, 3);
		assert.equal(feed.counters.lost, 1);
		assert.equal(feed.counters.duplicates, 1);
		assert.equal(feed.counters.heartbeats, 1);
		assert.equal(clock.latency.message.count(), 1);

		first.destroy();
		for (let waited = 0; open.length < 2 && waited < 2000; waited += 10) {
			await sleep(10);
		}
		assert.equal(open.length, 2);
		assert.deepEqual(asked[1], { after: "0", lastEventId: "3" });
		assert.equal(feed.counters.reconnects, 1);
	} finally {
		feed.stop();
		server.closeAllConnections();
		server.close();
	}
});

test("a refused feed opens again with its cursor in after", async () => {
	const asked: string[] = [];
	let answered = 0;
	const server = createServer((request, response) => {
		asked.push(request.url ?? "");
		answered += 1;
		if (answered === 2) {
			response.writeHead(429).end();
			return;
		}
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.flushHeaders();
		if (answered === 1) {
			response.write("data: {}\nid: 7\n\n");
			setTimeout(() => response.destroy(), 20);
		}
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;
	const feed = createFeed(
		{ host: "127.0.0.1", port, deliveryId: "dlv_0000000000000000", cookie: "" },
		timing(),
	);
	try {
		await feed.start();
		for (let waited = 0; asked.length < 3 && waited < 3000; waited += 10) {
			await sleep(10);
		}
		assert.equal(feed.counters.refused["429"], 1);
		assert.match(asked[2] ?? "", /after=7&/);
	} finally {
		feed.stop();
		server.closeAllConnections();
		server.close();
	}
});

test("a burst step is measured apart from other steps", () => {
	const event = (text: string) =>
		`data: {"kind":"run.progress","step":{"kind":"note","text":"${text}"}}`;
	assert.deepEqual(stampOf(event("bt=1000.5;")), {
		stamp: "burst",
		at: 1000.5,
	});
	assert.deepEqual(stampOf(event("st=1000.5;")), { stamp: "step", at: 1000.5 });
	assert.equal(
		stampOf('data: {"body":"lt=7; n=w1-1 @agent0 steps=500 every=5 burst"}')
			?.stamp,
		"message",
	);
});

test("the histogram reports percentiles within 1%", () => {
	const histogram = createHistogram();
	for (let value = 1; value <= 1000; value += 1) histogram.add(value);
	const summary = histogram.summary();
	assert.equal(summary.count, 1000);
	assert.ok(Math.abs(summary.p50 - 500) / 500 < 0.01);
	assert.ok(Math.abs(summary.p99 - 990) / 990 < 0.01);
	assert.ok(Math.abs(summary.max - 1000) / 1000 < 0.01);
});
