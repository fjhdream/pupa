import assert from "node:assert/strict";
import { connect, createServer, type Socket } from "node:net";
import { describe, type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import type {
	RunStep,
	TimelineEvent,
} from "../../packages/contract/src/events.ts";
import { newId, TraceId } from "../../packages/contract/src/ids.ts";
import {
	MessagePage,
	MessageReference,
	paths,
	StepPage,
	StepReference,
} from "../../packages/contract/src/web-api.ts";
import {
	currentTraceContext,
	runWithExplicitTrace,
} from "../runtime/diagnostics/index.ts";
import { createLogger } from "../runtime/log.ts";
import {
	createLocalEventStream,
	createPostgresEventStream,
} from "./event-stream.ts";
import { defaultOrgId } from "./store.ts";
import { openPostgresStore } from "./store-postgres.ts";
import { createTestDatabase } from "./test-postgres.ts";
import {
	collect,
	createDelivery,
	eventually,
	inviteToJoin,
	openEvents,
	setUpAdmin,
	startPupa,
} from "./testing.ts";

const silent = createLogger(() => {});

const makeEvent = (
	deliveryId: ReturnType<typeof newId.delivery>,
	seq: number,
	body: string,
): TimelineEvent => ({
	deliveryId,
	seq,
	at: new Date(Date.UTC(2026, 11, 2, 0, 0, seq)).toISOString(),
	kind: "message.posted",
	message: {
		id: newId.message(),
		authorId: newId.member(),
		body,
		mentions: [],
	},
});

test("PostgreSQL event stream broadcasts across nodes, heals gaps, and resumes from Last-Event-ID without duplicates", async (t) => {
	const databaseUrl = await createTestDatabase();
	const storeA = await openPostgresStore(databaseUrl);
	const storeB = await openPostgresStore(databaseUrl);
	const streamA = await createPostgresEventStream({
		databaseUrl,
		store: storeA,
		log: silent,
		nodeId: "node-a",
	});
	const streamB = await createPostgresEventStream({
		databaseUrl,
		store: storeB,
		log: silent,
		nodeId: "node-b",
	});
	t.after(async () => {
		await streamA.close();
		await streamB.close();
		await storeA.close();
		await storeB.close();
	});

	const deliveryId = newId.delivery();
	await storeA.insertDelivery({
		id: deliveryId,
		title: "Cross-node stream",
		brief: "",
		ownerId: newId.member(),
		createdAt: "2026-12-02T00:00:00.000Z",
		orgId: defaultOrgId,
	});

	const largeBody = `reply-${"x".repeat(12_000)}`;
	const e1 = makeEvent(deliveryId, 1, "first");
	const e2 = makeEvent(deliveryId, 2, largeBody);
	await storeA.insertEvents([e1, e2]);

	const liveOnB: TimelineEvent[] = [];
	const subB = streamB.subscribe(deliveryId, 1, (event) => {
		liveOnB.push(event);
	});
	t.after(() => subB.unsubscribe());
	const replay = (await Array.fromAsync(subB.replay)).flat();
	assert.deepEqual(
		replay.map((e) => e.seq),
		[2],
	);
	assert.equal(
		replay[0]?.kind === "message.posted" ? replay[0].message.body : "",
		largeBody,
	);

	const e3 = makeEvent(deliveryId, 3, "silent-in-notify");
	const e4 = makeEvent(deliveryId, 4, "notified-from-a");
	await storeA.insertEvents([e3, e4]);
	await streamA.publishEvents(deliveryId, [e4]);

	await eventually(
		() => liveOnB.length === 2,
		"node B heals seq 3 gap and delivers seq 3 and 4 in order",
	);
	assert.deepEqual(
		liveOnB.map((e) => e.seq),
		[3, 4],
	);

	const revokedOnB: string[][] = [];
	const offControl = streamB.onControl((signal) => {
		if (signal.kind === "sessions.revoked") {
			revokedOnB.push(signal.sessionKeys);
		}
	});
	t.after(offControl);
	await streamA.publishControl({
		kind: "sessions.revoked",
		sessionKeys: ["sess_1", "sess_2"],
	});
	await eventually(
		() => revokedOnB.length === 1,
		"node B receives session revocation control signal",
	);
	assert.deepEqual(revokedOnB, [["sess_1", "sess_2"]]);
});

test("in-process event stream replays after cursor and delivers live appends", async (t) => {
	const store = await openPostgresStore(await createTestDatabase());
	const stream = createLocalEventStream({ store });
	t.after(async () => {
		await stream.close();
		await store.close();
	});

	const deliveryId = newId.delivery();
	await store.insertDelivery({
		id: deliveryId,
		title: "Local stream",
		brief: "",
		ownerId: newId.member(),
		createdAt: "2026-12-02T00:00:00.000Z",
		orgId: defaultOrgId,
	});
	const e1 = makeEvent(deliveryId, 1, "one");
	await store.insertEvents([e1]);

	const live: TimelineEvent[] = [];
	const sub = stream.subscribe(deliveryId, 0, (event) => live.push(event));
	t.after(() => sub.unsubscribe());
	assert.deepEqual(
		(await Array.fromAsync(sub.replay)).flat().map((e) => e.seq),
		[1],
	);

	const e2 = makeEvent(deliveryId, 2, "two");
	await store.insertEvents([e2]);
	await stream.publishEvents(deliveryId, [e2]);
	assert.deepEqual(
		live.map((e) => e.seq),
		[2],
	);
});

test("a subscriber catches up after a failed read of the events it missed", async (t) => {
	const store = await openPostgresStore(await createTestDatabase());
	let isDown = false;
	const eventsAfter: typeof store.eventsAfter = async (...args) => {
		if (isDown) throw new Error("the database is restarting");
		return store.eventsAfter(...args);
	};
	const stream = createLocalEventStream({ store: { ...store, eventsAfter } });
	const deliveryId = newId.delivery();
	await store.insertDelivery({
		id: deliveryId,
		title: "Missed events",
		brief: "",
		ownerId: newId.member(),
		createdAt: "2026-12-02T00:00:00.000Z",
		orgId: defaultOrgId,
	});
	const live: number[] = [];
	const sub = stream.subscribe(deliveryId, 0, ({ seq }) => live.push(seq));
	t.after(async () => {
		sub.unsubscribe();
		await stream.close();
		await store.close();
	});
	await Array.fromAsync(sub.replay);

	const events = [1, 2, 3].map((seq) => makeEvent(deliveryId, seq, "news"));
	await store.insertEvents(events);
	isDown = true;
	await stream.publishEvents(deliveryId, events.slice(1, 2));
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(live, []);
	isDown = false;
	await stream.publishEvents(deliveryId, events.slice(2));
	await eventually(() => live.length === 3, "all three events arrive");
	assert.deepEqual(live, [1, 2, 3]);
});

test("an event published while a catch-up is ending still arrives", async () => {
	const store = await openPostgresStore(await createTestDatabase());
	try {
		const deliveryId = newId.delivery();
		const [e1, e2, e3] = [1, 2, 3].map((seq) =>
			makeEvent(deliveryId, seq, "news"),
		);
		assert.ok(e1 && e2 && e3);
		for (let ticks = 0; ticks < 12; ticks += 1) {
			let missed: TimelineEvent[] = [];
			const reading = Promise.withResolvers<TimelineEvent[]>();
			const stream = createLocalEventStream({
				store: {
					...store,
					eventsAfter: () =>
						missed.length === 0 ? Promise.resolve([]) : reading.promise,
				},
			});
			const live: number[] = [];
			const sub = stream.subscribe(deliveryId, 0, ({ seq }) => live.push(seq));
			await Array.fromAsync(sub.replay);
			missed = [e1, e2];
			await stream.publishEvents(deliveryId, [e2]);
			reading.resolve(missed);
			for (let tick = 0; tick < ticks; tick += 1) {
				await Promise.resolve();
			}
			await stream.publishEvents(deliveryId, [e3]);
			await new Promise((resolve) => setImmediate(resolve));
			sub.unsubscribe();
			assert.deepEqual(live, [1, 2, 3], `published after ${ticks} ticks`);
		}
	} finally {
		await store.close();
	}
});

async function listenersOf(admin: pg.Client) {
	const { rows } = await admin.query<{ pid: number }>(
		`SELECT pid FROM pg_stat_activity
		WHERE datname = current_database() AND application_name = 'pupa-stream-sub'`,
	);
	return rows.map(({ pid }) => pid);
}

test("a listener that fails while it reconnects is replaced by one connection, and close ends it", async (t) => {
	const databaseUrl = await createTestDatabase();
	const store = await openPostgresStore(databaseUrl);
	const admin = new pg.Client({ connectionString: databaseUrl });
	await admin.connect();
	let failures = 0;
	const failed: string[] = [];
	const stream = await createPostgresEventStream({
		databaseUrl,
		store: {
			...store,
			eventsAfter: async (...args) => {
				if (failures > 0) {
					failures -= 1;
					throw new Error("the database is restarting");
				}
				return store.eventsAfter(...args);
			},
		},
		log: createLogger((line) => failed.push(line)),
	});
	t.after(async () => {
		await stream.close();
		await store.close();
		await admin.end();
	});
	const sub = stream.subscribe(newId.delivery(), 0, () => {});
	t.after(() => sub.unsubscribe());
	await Array.fromAsync(sub.replay);

	const [firstPid] = await listenersOf(admin);
	assert.ok(firstPid);
	failures = 1;
	await admin.query("SELECT pg_terminate_backend($1)", [firstPid]);
	await eventually(
		() => failed.some((line) => line.includes("stream.listener_failed")),
		"the first reconnect fails while it catches up",
	);
	await eventually(
		async () => (await listenersOf(admin)).length > 0,
		"a listener is back",
	);
	await sleep(750);
	assert.equal((await listenersOf(admin)).length, 1);

	const signals: string[] = [];
	const other = await createPostgresEventStream({
		databaseUrl,
		store,
		log: silent,
	});
	t.after(() => other.close());
	stream.onControl((signal) => signals.push(signal.kind));
	await other.publishControl({ kind: "outbox.wakeup" });
	await eventually(() => signals.length > 0, "the signal arrives");
	await sleep(50);
	assert.deepEqual(signals, ["outbox.wakeup"]);

	await other.close();
	await stream.close();
	await eventually(
		async () => (await listenersOf(admin)).length === 0,
		"close ends every listener",
	);
});

test("closing the stream ends a listener that is still connecting", async (t) => {
	const databaseUrl = new URL(await createTestDatabase());
	const store = await openPostgresStore(databaseUrl.href);
	const target = {
		host: databaseUrl.hostname,
		port: Number(databaseUrl.port),
	};
	let answers = true;
	const clients = new Set<Socket>();
	const proxy = createServer((client) => {
		clients.add(client);
		client.on("error", () => {});
		client.on("close", () => clients.delete(client));
		if (!answers) {
			client.resume();
			return;
		}
		const upstream = connect(target);
		upstream.on("error", () => client.destroy());
		client.on("close", () => upstream.destroy());
		client.pipe(upstream).pipe(client);
	});
	await new Promise<void>((resolve) =>
		proxy.listen(0, "127.0.0.1", () => resolve()),
	);
	const address = proxy.address();
	assert.ok(address !== null && typeof address === "object");
	databaseUrl.hostname = "127.0.0.1";
	databaseUrl.port = String(address.port);
	const stream = await createPostgresEventStream({
		databaseUrl: databaseUrl.href,
		store,
		log: silent,
	});
	t.after(async () => {
		await stream.close();
		for (const client of clients) {
			client.destroy();
		}
		await new Promise((resolve) => proxy.close(resolve));
		await store.close();
	});

	answers = false;
	for (const client of clients) {
		client.destroy();
	}
	await eventually(() => clients.size === 0, "the first listener is gone");
	await eventually(() => clients.size === 1, "the listener reconnects");
	await stream.close();
	await eventually(() => clients.size === 0, "its connection ends");
});

test("EventStream isolates subscriber ALS traces from publishers on direct delivery and gap catch-up", async (t) => {
	const rawStore = await openPostgresStore(await createTestDatabase());
	const catchUpQueryTraces: Array<string | undefined> = [];
	const store = {
		...rawStore,
		eventsAfter: async (
			deliveryId: ReturnType<typeof newId.delivery>,
			afterSeq: number,
		) => {
			if (afterSeq >= 2) {
				catchUpQueryTraces.push(currentTraceContext()?.traceId);
			}
			return rawStore.eventsAfter(deliveryId, afterSeq);
		},
	};
	const stream = createLocalEventStream({ store });
	t.after(async () => {
		await stream.close();
		await rawStore.close();
	});

	const deliveryId = newId.delivery();
	await rawStore.insertDelivery({
		id: deliveryId,
		title: "Trace isolation",
		brief: "",
		ownerId: newId.member(),
		createdAt: "2026-12-02T00:00:00.000Z",
		orgId: defaultOrgId,
	});
	const e1 = makeEvent(deliveryId, 1, "seed");
	await rawStore.insertEvents([e1]);

	const subTrace = TraceId.parse("trc_sub_isolated_01");
	const pubDirectTrace = TraceId.parse("trc_pub_direct_0002");
	const pubGapTrace = TraceId.parse("trc_pub_gap_0000003");
	const seen: Array<{ seq: number; traceId: string | undefined }> = [];

	const sub = runWithExplicitTrace(subTrace, () =>
		stream.subscribe(deliveryId, 0, (event) => {
			seen.push({ seq: event.seq, traceId: currentTraceContext()?.traceId });
		}),
	);
	t.after(() => sub.unsubscribe());
	await Array.fromAsync(sub.replay);

	const e2 = makeEvent(deliveryId, 2, "direct");
	await rawStore.insertEvents([e2]);
	await runWithExplicitTrace(pubDirectTrace, () =>
		stream.publishEvents(deliveryId, [e2]),
	);

	const e3 = makeEvent(deliveryId, 3, "gap-hidden");
	const e4 = makeEvent(deliveryId, 4, "gap-trigger");
	await rawStore.insertEvents([e3, e4]);
	await runWithExplicitTrace(pubGapTrace, () =>
		stream.publishEvents(deliveryId, [e4]),
	);

	await eventually(
		() => seen.length === 3,
		"direct and gap-healed events are delivered",
	);
	assert.deepEqual(seen, [
		{ seq: 2, traceId: subTrace },
		{ seq: 3, traceId: subTrace },
		{ seq: 4, traceId: subTrace },
	]);
	assert.deepEqual(catchUpQueryTraces, [subTrace]);
});

test("PostgreSQL event stream propagates traceId across control signals while isolating subscriber callbacks", async (t) => {
	const databaseUrl = await createTestDatabase();
	const storeA = await openPostgresStore(databaseUrl);
	const storeB = await openPostgresStore(databaseUrl);
	const streamA = await createPostgresEventStream({
		databaseUrl,
		store: storeA,
		log: silent,
		nodeId: "node-trace-a",
	});
	const streamB = await createPostgresEventStream({
		databaseUrl,
		store: storeB,
		log: silent,
		nodeId: "node-trace-b",
	});
	t.after(async () => {
		await streamA.close();
		await streamB.close();
		await storeA.close();
		await storeB.close();
	});

	const deliveryId = newId.delivery();
	await storeA.insertDelivery({
		id: deliveryId,
		title: "PG trace propagation",
		brief: "",
		ownerId: newId.member(),
		createdAt: "2026-12-02T00:00:00.000Z",
		orgId: defaultOrgId,
	});

	const subTraceB = TraceId.parse("trc_pg_sub_b_000001");
	const pubTraceA = TraceId.parse("trc_pg_pub_a_000002");
	const ctrlTraceA = TraceId.parse("trc_pg_ctrl_a_00003");

	const eventTracesOnB: Array<string | undefined> = [];
	const subB = runWithExplicitTrace(subTraceB, () =>
		streamB.subscribe(deliveryId, 0, () => {
			eventTracesOnB.push(currentTraceContext()?.traceId);
		}),
	);
	t.after(() => subB.unsubscribe());
	await Array.fromAsync(subB.replay);

	const e1 = makeEvent(deliveryId, 1, "cross-node");
	await storeA.insertEvents([e1]);
	await runWithExplicitTrace(pubTraceA, () =>
		streamA.publishEvents(deliveryId, [e1]),
	);
	await eventually(
		() => eventTracesOnB.length === 1,
		"node B receives event from node A",
	);
	assert.deepEqual(eventTracesOnB, [subTraceB]);

	const controlTracesOnB: Array<string | undefined> = [];
	const off = streamB.onControl((signal) => {
		if (signal.kind === "outbox.wakeup") {
			controlTracesOnB.push(currentTraceContext()?.traceId);
		}
	});
	t.after(off);

	await runWithExplicitTrace(ctrlTraceA, () =>
		streamA.publishControl({ kind: "outbox.wakeup" }),
	);
	await eventually(
		() => controlTracesOnB.length === 1,
		"node B receives control signal with traceId",
	);
	assert.deepEqual(controlTracesOnB, [ctrlTraceA]);

	await streamA.publishControl({ kind: "outbox.wakeup" });
	await eventually(
		() => controlTracesOnB.length === 2,
		"node B accepts control signal omitting traceId from older or untraced nodes",
	);
	assert.deepEqual(controlTracesOnB, [ctrlTraceA, undefined]);
});

test("SSE only reads the next history page as the client drains the stream", async (t) => {
	const pupa = await startPupa();
	const { store } = pupa;
	t.after(() => pupa.close());
	const { client } = await setUpAdmin(pupa.app);
	const { id } = await createDelivery(client);
	const after = (await store.eventsAfter(id, 0)).at(-1)?.seq ?? 0;
	const history = Array.from({ length: 513 }, (_, i) =>
		makeEvent(id, after + i + 1, String(i)),
	);
	await store.insertEvents(history);

	const read = store.eventsAfter;
	let rows = 0;
	const pendingReads = new Set<Promise<unknown>>();
	store.eventsAfter = (...args) => {
		const call = read(...args).then((events) => {
			rows += events.length;
			return events;
		});
		pendingReads.add(call);
		void call.finally(() => pendingReads.delete(call));
		return call;
	};
	async function settleReads() {
		while (pendingReads.size > 0) {
			await Promise.all([...pendingReads]);
		}
	}
	const paused = await openEvents(client, id, { after });
	const firstPage = rows;
	assert.ok(firstPage > 0 && firstPage < history.length);
	await paused.body?.cancel();
	await settleReads();
	const pausedRows = rows;
	assert.ok(pausedRows >= firstPage && pausedRows <= 2 * firstPage);
	assert.ok(pausedRows < history.length);
	const resumed = await openEvents(client, id, {
		after: 0,
		lastEventId: after,
	});
	const resumedInitial = rows - pausedRows;
	assert.ok(resumedInitial > 0 && resumedInitial <= 2 * firstPage);
	assert.ok(resumedInitial < history.length);
	const seen = await collect(
		resumed,
		(events) => events.length === history.length,
	);
	await settleReads();
	assert.deepEqual(seen, history);
	assert.equal(rows, pausedRows + history.length);
});

const readFrame = (t: TestContext, raw: Response) => {
	assert.equal(raw.status, 200);
	assert.ok(raw.body);
	const reader = raw.body.pipeThrough(new TextDecoderStream()).getReader();
	t.after(() => reader.cancel());
	let buffer = "";
	return async () => {
		while (!buffer.includes("\n\n")) {
			const chunk = await reader.read();
			assert.equal(chunk.done, false, "the event stream ended early");
			buffer += chunk.value;
		}
		const end = buffer.indexOf("\n\n") + 2;
		const frame = buffer.slice(0, end);
		buffer = buffer.slice(end);
		return frame;
	};
};

describe("PostgreSQL event replay", () => {
	test("full paged reopens skip archived reads without crossing rooms or losing appends", async (t) => {
		const pupa = await startPupa();
		const { store } = pupa;
		t.after(() => pupa.close());
		const { client } = await setUpAdmin(pupa.app);
		const { id } = await createDelivery(client);
		const other = await createDelivery(client);
		const guest = await inviteToJoin(pupa.app, client, other.id, {
			email: "guest@example.com",
			displayName: "Guest",
		});
		const after = await store.latestEventSeq(id);
		await store.insertEvents(
			Array.from({ length: 192 - after }, (_, i) =>
				makeEvent(id, after + i + 1, `body ${after + i + 1}`),
			),
		);
		const eventsAfter = store.eventsAfter;
		let rows = 0;
		store.eventsAfter = async (...args) => {
			const page = await eventsAfter(...args);
			if (args[0] === id) rows += page.length;
			return page;
		};
		const query = "?history=paged&steps=paged";
		const url = paths.events(id) + query;
		const replay = async () => {
			const read = readFrame(t, await client.get(url));
			assert.equal(await read(), "event: history\ndata: 192\n\n");
			const frames = [];
			for (let seq = 1; seq <= 192; seq++) {
				const frame = await read();
				assert.ok(frame.endsWith(`\nid: ${seq}\n\n`));
				frames.push(frame);
			}
			return frames;
		};
		const cold = await replay();
		assert.equal(rows, 192);
		assert.match(cold[127] ?? "", /"kind":"message.ref"/);
		assert.match(cold[128] ?? "", /"body":"body 129"/);
		assert.equal((await guest.client.get(url)).status, 404);
		const elsewhere = readFrame(
			t,
			await guest.client.get(paths.events(other.id) + query),
		);
		await elsewhere();
		assert.ok((await elsewhere()).includes(other.id));
		rows = 0;
		assert.deepEqual(await replay(), cold);
		assert.equal(rows, 64);

		const resumed = readFrame(
			t,
			await client.get(url, { "last-event-id": "7" }),
		);
		await resumed();
		assert.equal(await resumed(), cold[7]);
		const reopen = readFrame(t, await client.get(url));
		assert.equal(await reopen(), "event: history\ndata: 192\n\n");
		assert.equal(
			(await client.post(paths.messages(id), { body: "during" })).status,
			201,
		);
		for (const frame of cold) assert.equal(await reopen(), frame);
		assert.match(await reopen(), /"body":"during".*\nid: 193/);
		assert.equal(
			(await client.post(paths.messages(id), { body: "live" })).status,
			201,
		);
		assert.match(await reopen(), /"body":"live".*\nid: 194/);
	});
	test("only opted-in replay defers old long step text, preserving batch and tool identity", async (t) => {
		const pupa = await startPupa();
		const { store } = pupa;
		t.after(() => pupa.close());
		const { client } = await setUpAdmin(pupa.app);
		const { id } = await createDelivery(client);
		const after = await store.latestEventSeq(id);
		const runId = newId.run();
		const at = new Date().toISOString();
		const text = "x".repeat(513);
		const tool = { kind: "tool", tool: "Read", callId: "c1" } as const;
		const steps: RunStep[] = [
			{ kind: "note", text },
			{ kind: "note", text: text.slice(1) },
			{ kind: "tool-result", callId: tool.callId, ok: false },
			{ ...tool, summary: text },
			{ kind: "note", text },
		];
		const events = steps.map((step, i) => ({
			deliveryId: id,
			seq: after + i + 1,
			at,
			kind: "run.progress" as const,
			runId,
			step,
			batch: i,
		}));
		await store.insertEvents([
			...events,
			...Array.from({ length: 63 }, (_, i) =>
				makeEvent(id, after + 6 + i, "tail"),
			),
		]);
		for (const query of [
			"steps=paged",
			"history=paged",
			"history=paged&steps=paged",
		]) {
			const read = readFrame(
				t,
				await client.get(`${paths.events(id)}?after=${after}&${query}`),
			);
			if (query.includes("history"))
				assert.match(await read(), /^event: history/);
			for (const event of events) {
				const frame = await read();
				assert.ok(frame.endsWith(`\nid: ${event.seq}\n\n`));
				const wire = JSON.parse(frame.split("\n")[0]?.slice(6) ?? "");
				if (query.includes("&") && (event.batch === 0 || event.batch === 3)) {
					StepReference.parse(wire);
					assert.deepEqual(wire, {
						...event,
						kind: "step.ref",
						step: event.batch === 0 ? { kind: "note" } : tool,
					});
				} else assert.deepEqual(wire, event);
			}
		}
		const url = paths.stepPage(id);
		const response = await client.get(`${url}?after=${after}`);
		assert.equal(response.status, 200);
		assert.deepEqual(
			StepPage.parse(await response.json()).steps,
			events.map(({ seq, step }) => ({ seq, step, runId })),
		);
		assert.equal((await client.get(`${url}?after=-1`)).status, 400);
		const other = await createDelivery(client);
		assert.deepEqual(
			await (await client.get(paths.stepPage(other.id))).json(),
			{ steps: [] },
		);
	});
	test("paged replay references only old messages and preserves every cursor, page and live reply", async (t) => {
		const pupa = await startPupa();
		const { store } = pupa;
		t.after(() => pupa.close());
		const { client } = await setUpAdmin(pupa.app);
		const { id } = await createDelivery(client);
		const initial = await store.eventsAfter(id, 0);
		const after = initial.at(-1)?.seq ?? 0;
		const messages = Array.from({ length: 66 }, (_, i) =>
			makeEvent(id, after + i + 1, `body ${i}`),
		);
		await store.insertEvents(messages);
		const raw = await client.get(`${paths.events(id)}?history=paged`);
		const read = readFrame(t, raw);
		assert.equal(
			await read(),
			`event: history\ndata: ${after + messages.length}\n\n`,
		);
		for (const event of [...initial, ...messages]) {
			const frame = await read();
			assert.ok(frame.endsWith(`\nid: ${event.seq}\n\n`));
			const wire = JSON.parse(frame.split("\n")[0]?.slice(6) ?? "");
			if (event.kind === "message.posted" && event.seq <= after + 2) {
				const { message, ...envelope } = event;
				assert.deepEqual(wire, {
					...envelope,
					kind: "message.ref",
					id: message.id,
					authorId: message.authorId,
				});
				MessageReference.parse(wire);
			} else assert.deepEqual(wire, event);
		}
		const posted = await client.post(paths.messages(id), { body: "live" });
		assert.equal(posted.status, 201);
		assert.match(await read(), /"body":"live"/);
		const page = async (cursor: number) => {
			const response = await client.get(
				`${paths.messagePage(id)}?after=${cursor}`,
			);
			assert.equal(response.status, 200);
			return MessagePage.parse(await response.json()).messages;
		};
		assert.equal((await page(0)).length, 64 - after);
		const first = await page(after);
		assert.deepEqual(
			first,
			messages.slice(0, 64).map((event) => {
				assert.equal(event.kind, "message.posted");
				return { seq: event.seq, message: event.message };
			}),
		);
		assert.deepEqual(
			(await page(after + 64)).map((row) => row.message.body),
			["body 64", "body 65", "live"],
		);
		assert.equal(
			(await client.get(`${paths.messagePage(id)}?after=-1`)).status,
			400,
		);
		const plain = await collect(
			await openEvents(client, id, { after }),
			(events) => events.length >= messages.length,
		);
		assert.deepEqual(plain.slice(0, messages.length), messages);
	});
});
