import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { TimelineEvent } from "../../packages/contract/src/events.ts";
import { newId } from "../../packages/contract/src/ids.ts";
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
		workspaceDir: "/work/stream",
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
		workspaceDir: "/work/local",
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
