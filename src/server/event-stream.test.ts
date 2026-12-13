import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { TimelineEvent } from "../../packages/contract/src/events.ts";
import { newId, TraceId } from "../../packages/contract/src/ids.ts";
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
import { openSqliteStore } from "./store-sqlite.ts";
import { createTestDatabase } from "./test-postgres.ts";
import { eventually } from "./testing.ts";

const tempDirs: string[] = [];
after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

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
	const subB = await streamB.subscribe(deliveryId, 1, (event) => {
		liveOnB.push(event);
	});
	t.after(() => subB.unsubscribe());
	assert.deepEqual(
		subB.replay.map((e) => e.seq),
		[2],
	);
	assert.equal(
		subB.replay[0]?.kind === "message.posted"
			? subB.replay[0].message.body
			: "",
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

test("SQLite local event stream replays after cursor and delivers live appends", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-local-stream-"));
	tempDirs.push(dir);
	const store = await openSqliteStore(join(dir, "pupa.sqlite"));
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
	const sub = await stream.subscribe(deliveryId, 0, (event) =>
		live.push(event),
	);
	t.after(() => sub.unsubscribe());
	assert.deepEqual(
		sub.replay.map((e) => e.seq),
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

test("EventStream isolates subscriber ALS traces from publishers on direct delivery and gap catch-up", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-trace-stream-"));
	tempDirs.push(dir);
	const rawStore = await openSqliteStore(join(dir, "pupa.sqlite"));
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

	const sub = await runWithExplicitTrace(subTrace, () =>
		stream.subscribe(deliveryId, 0, (event) => {
			seen.push({ seq: event.seq, traceId: currentTraceContext()?.traceId });
		}),
	);
	t.after(() => sub.unsubscribe());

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
	const subB = await runWithExplicitTrace(subTraceB, () =>
		streamB.subscribe(deliveryId, 0, () => {
			eventTracesOnB.push(currentTraceContext()?.traceId);
		}),
	);
	t.after(() => subB.unsubscribe());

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
