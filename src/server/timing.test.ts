import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { paths } from "../../packages/contract/src/web-api.ts";
import { createStreamSlots, streamFrames } from "./http.ts";
import {
	clientAt,
	collect,
	createDelivery,
	hasMessage,
	listen,
	password,
	say,
	setUpAdmin,
	startPupa,
} from "./testing.ts";
import {
	formatServerTiming,
	initRequestTiming,
	isServerTimingEnabled,
	recordTiming,
	timeSpan,
	timeSync,
} from "./timing.ts";

type ParsedMetric = {
	name: string;
	dur: number;
	desc?: string;
};

const parseServerTiming = (header: string): ParsedMetric[] =>
	header.split(/,\s*/).map((entry) => {
		const parts = entry.split(";");
		const name = parts[0] ?? "";
		let dur: number | undefined;
		let desc: string | undefined;
		for (const param of parts.slice(1)) {
			if (param.startsWith("dur=")) {
				const raw = param.slice(4);
				assert.match(raw, /^\d+\.\d{2}$/, `invalid dur format in ${entry}`);
				dur = Number(raw);
			} else if (param.startsWith('desc="') && param.endsWith('"')) {
				desc = param.slice(6, -1);
			}
		}
		assert.notEqual(dur, undefined, `missing dur in ${entry}`);
		return { name, dur: dur ?? 0, ...(desc === undefined ? {} : { desc }) };
	});

const withServerTimingEnv = async (
	value: string | undefined,
	work: () => Promise<void> | void,
) => {
	const previous = process.env.PUPA_SERVER_TIMING;
	if (value === undefined) delete process.env.PUPA_SERVER_TIMING;
	else process.env.PUPA_SERVER_TIMING = value;
	try {
		await work();
	} finally {
		if (previous === undefined) delete process.env.PUPA_SERVER_TIMING;
		else process.env.PUPA_SERVER_TIMING = previous;
	}
};

test("formatServerTiming skips uninitialized requests and formats RFC 7231 spans", async () => {
	await withServerTimingEnv(undefined, async () => {
		const uninitialized = new Request("http://localhost/api/deliveries");
		assert.equal(formatServerTiming(uninitialized), undefined);
		recordTiming(uninitialized, "auth", 1.5);
		assert.equal(await timeSpan(uninitialized, "db", async () => "ok"), "ok");
		assert.equal(
			timeSync(uninitialized, "replay_encode", () => 42),
			42,
		);
		assert.equal(formatServerTiming(uninitialized), undefined);

		const req = new Request("http://localhost/api/deliveries");
		initRequestTiming(req);
		assert.equal(formatServerTiming(req), undefined);

		recordTiming(req, "auth", 1.234);
		recordTiming(req, "replay_db", 2.5, "n=7");
		recordTiming(req, "clamped", -3);
		recordTiming(req, "escaped", 0.5, 'a"b\\c\nd');

		assert.equal(
			formatServerTiming(req),
			'auth;dur=1.23, replay_db;desc="n=7";dur=2.50, clamped;dur=0.00, escaped;desc="a\\"b\\\\c d";dur=0.50',
		);

		const measured = new Request("http://localhost/api/deliveries/1/events");
		initRequestTiming(measured);
		const rows = await timeSpan(
			measured,
			"db",
			async () => ["a", "b"],
			(list) => `n=${list.length}`,
		);
		assert.deepEqual(rows, ["a", "b"]);
		const encoded = timeSync(measured, "replay_encode", () => "encoded");
		assert.equal(encoded, "encoded");
		await assert.rejects(
			() =>
				timeSpan(measured, "seat", async () => {
					throw new Error("boom");
				}),
			/boom/,
		);

		const header = formatServerTiming(measured);
		assert.ok(header);
		const metrics = parseServerTiming(header);
		assert.deepEqual(
			metrics.map((metric) => metric.name),
			["db", "replay_encode", "seat"],
		);
		assert.equal(metrics[0]?.desc, "n=2");
		assert.equal(metrics[1]?.desc, undefined);
		assert.equal(metrics[2]?.desc, undefined);
	});
});

test("PUPA_SERVER_TIMING=0 disables timing collection", async () => {
	await withServerTimingEnv("0", async () => {
		assert.equal(isServerTimingEnabled(), false);
		const req = new Request("http://localhost/api/deliveries");
		initRequestTiming(req);
		recordTiming(req, "auth", 1);
		assert.equal(await timeSpan(req, "db", async () => "value"), "value");
		assert.equal(formatServerTiming(req), undefined);
	});
});

test("real HTTP requests to /api/deliveries and SSE /api/deliveries/:id/events emit Server-Timing without secrets", async (t) => {
	await withServerTimingEnv(undefined, async () => {
		const pupa = await startPupa();
		t.after(() => pupa.close());
		const server = await listen(pupa.app);
		t.after(() => server.close());

		const secretTitle = "TopSecretDeliveryTitle991";
		const ana = await setUpAdmin(pupa.app, {
			email: "secret-ana@example.com",
			displayName: "Ana Secret",
		});
		assert.ok(ana.client.cookie);
		const httpClient = clientAt(server.url, ana.client.cookie);

		const delivery = await createDelivery(httpClient, { title: secretTitle });
		const firstMsg = await say(httpClient, delivery.id, "hello timing");
		const secondMsg = await say(httpClient, delivery.id, "second message");

		const secrets = [
			ana.client.cookie,
			ana.client.cookie.split("=")[1] ?? "",
			"pss_",
			ana.user.email,
			password,
			secretTitle,
			delivery.id,
		];
		const assertNoSecrets = (header: string) => {
			for (const secret of secrets) {
				assert.equal(
					header.includes(secret),
					false,
					`Server-Timing leaked ${secret}: ${header}`,
				);
			}
		};

		const listResponse = await httpClient.get(paths.deliveries);
		assert.equal(listResponse.status, 200);
		const listTiming = listResponse.headers.get("server-timing");
		assert.ok(listTiming, "GET /api/deliveries must emit Server-Timing");
		assertNoSecrets(listTiming);
		const listMetrics = parseServerTiming(listTiming);
		assert.deepEqual(
			listMetrics.map((metric) => metric.name),
			["auth", "db", "total"],
		);
		assert.equal(listMetrics[1]?.desc, "n=1");

		const postResponse = await httpClient.post(paths.messages(delivery.id), {
			body: "third message",
		});
		assert.equal(postResponse.status, 201);
		const postTiming = postResponse.headers.get("server-timing");
		assert.ok(postTiming, "POST message must emit Server-Timing");
		assertNoSecrets(postTiming);
		const postNames = parseServerTiming(postTiming).map(
			(metric) => metric.name,
		);
		assert.ok(postNames.includes("auth"));
		assert.ok(postNames.includes("seat"));
		assert.ok(postNames.includes("total"));

		const sseResponse = await httpClient.get(paths.events(delivery.id));
		assert.equal(sseResponse.status, 200);
		assert.equal(sseResponse.headers.get("content-type"), "text/event-stream");
		const sseTiming = sseResponse.headers.get("server-timing");
		assert.ok(sseTiming, "SSE HTTP 200 response must emit Server-Timing");
		assertNoSecrets(sseTiming);

		const events = await collect(
			sseResponse,
			(seen) => hasMessage(firstMsg)(seen) && hasMessage(secondMsg)(seen),
		);
		assert.ok(events.length >= 3);

		const sseMetrics = parseServerTiming(sseTiming);
		assert.deepEqual(
			sseMetrics.map((metric) => metric.name),
			["auth", "seat", "replay_db", "replay_encode", "total"],
		);
		const replayMetric = sseMetrics.find(
			(metric) => metric.name === "replay_db",
		);
		assert.match(replayMetric?.desc ?? "", /^n=\d+$/);
		const replayCount = Number(replayMetric?.desc?.slice(2));
		assert.ok(
			replayCount >= 4,
			`expected >=4 replay events, got ${replayCount}`,
		);

		await withServerTimingEnv("0", async () => {
			const disabledList = await httpClient.get(paths.deliveries);
			assert.equal(disabledList.status, 200);
			assert.equal(disabledList.headers.get("server-timing"), null);

			const disabledSse = await httpClient.get(paths.events(delivery.id));
			assert.equal(disabledSse.status, 200);
			assert.equal(disabledSse.headers.get("server-timing"), null);
			await disabledSse.body?.cancel();
		});
	});
});

test("streamFrames releases its slot if open rejects", async () => {
	const closing = new AbortController();
	const slots = createStreamSlots({ total: 2, each: { session: 2 } });
	const app = new Hono();
	app.onError((_error, c) => c.text("failed", 500));
	app.get("/", (c) => {
		const release = slots.take({ session: "ana" });
		assert.ok(release);
		return streamFrames(
			c,
			{ closing: closing.signal, heartbeatMs: 50, alive: () => true, release },
			async () => {
				throw new Error("subscribe failed");
			},
		);
	});

	const response = await app.request("/");
	assert.equal(response.status, 500);
	assert.equal(slots.open(), 0);
});
