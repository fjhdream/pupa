import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import fc from "fast-check";
import type { TimelineEvent } from "../../packages/contract/src/events.ts";
import {
	DeliveryId,
	MemberId,
	MessageId,
} from "../../packages/contract/src/ids.ts";
import { pbtOptions } from "../../packages/contract/src/pbt.ts";
import { createLogger } from "../runtime/log.ts";
import {
	createLocalEventStream,
	createPostgresEventStream,
	type EventStream,
} from "./event-stream.ts";
import { defaultOrgId, type Store } from "./store.ts";
import { openPostgresStore } from "./store-postgres.ts";
import { openSqliteStore } from "./store-sqlite.ts";
import { createTestDatabase } from "./test-postgres.ts";
import { eventually } from "./testing.ts";

const hasTestPostgres = Boolean(process.env.PUPA_TEST_ADMIN_URL?.trim());
const silent = createLogger(() => {});
const tempDirs: string[] = [];

after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const makeTempDir = (prefix: string) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};

let idCounter = 0;
const nextId = <T>(prefix: string, parse: (raw: string) => T): T =>
	parse(`${prefix}_${(++idCounter).toString(36).padStart(16, "0")}`);

const nextDeliveryId = () => nextId("dlv", (v) => DeliveryId.parse(v));
const nextMemberId = () => nextId("mem", (v) => MemberId.parse(v));
const nextMessageId = () => nextId("msg", (v) => MessageId.parse(v));

type PauseGate = {
	arm(deliveryId: DeliveryId): {
		paused: Promise<void>;
		release: () => void;
	};
};

const wrapStoreWithPauseGate = (
	store: Store,
): { store: Store; gate: PauseGate } => {
	let pending:
		| {
				deliveryId: DeliveryId;
				paused: PromiseWithResolvers<void>;
				release: PromiseWithResolvers<void>;
		  }
		| undefined;

	const wrapped = new Proxy(store, {
		get(target, prop, receiver) {
			if (prop === "eventsAfter") {
				return async (
					deliveryId: DeliveryId,
					afterSeq: number,
					limit?: number,
				) => {
					const rows = await target.eventsAfter(deliveryId, afterSeq, limit);
					if (pending !== undefined && pending.deliveryId === deliveryId) {
						const active = pending;
						pending = undefined;
						active.paused.resolve();
						await active.release.promise;
					}
					return rows;
				};
			}
			return Reflect.get(target, prop, receiver);
		},
	});

	return {
		store: wrapped,
		gate: {
			arm: (deliveryId) => {
				const paused = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				pending = { deliveryId, paused, release };
				return {
					paused: paused.promise,
					release: () => release.resolve(),
				};
			},
		},
	};
};

const makeEvent = (
	deliveryId: DeliveryId,
	authorId: MemberId,
	seq: number,
	body: string,
): TimelineEvent => ({
	deliveryId,
	seq,
	at: new Date(Date.UTC(2026, 11, 9, 0, 0, seq)).toISOString(),
	kind: "message.posted",
	message: {
		id: nextMessageId(),
		authorId,
		body,
		mentions: [],
	},
});

type NodeId = "A" | "B";
type DeliveryMode = "publish-all" | "notify-seq" | "publish-tail-gap";

type TrackedSub = {
	id: number;
	node: NodeId;
	roomIdx: 0 | 1;
	deliveryId: DeliveryId;
	afterSeq: number;
	received: TimelineEvent[];
	active: boolean;
	countAtUnsub: number;
	unsubscribe: () => void;
};

type StreamModel = {
	events: [TimelineEvent[], TimelineEvent[]];
	nextSubId: number;
	subs: TrackedSub[];
};

type StreamReal = {
	roomIds: [DeliveryId, DeliveryId];
	authorId: MemberId;
	stores: Record<NodeId, Store>;
	streams: Record<NodeId, EventStream>;
	pauseGateB: PauseGate;
	crossNode: boolean;
};

const pickAfterSeq = (currentSeq: number, cursorRatio: number): number => {
	if (currentSeq === 0) return 0;
	return Math.min(currentSeq, Math.floor((currentSeq + 1) * cursorRatio));
};

const appendAndDeliver = async (
	m: StreamModel,
	r: StreamReal,
	node: NodeId,
	roomIdx: 0 | 1,
	bodies: readonly string[],
	mode: DeliveryMode,
): Promise<TimelineEvent[]> => {
	const deliveryId = r.roomIds[roomIdx];
	const roomEvents = m.events[roomIdx];
	const baseSeq = roomEvents.length;
	const batch = bodies.map((body, idx) =>
		makeEvent(deliveryId, r.authorId, baseSeq + idx + 1, body),
	);
	await r.stores[node].insertEvents(batch);
	roomEvents.push(...batch);

	const last = batch.at(-1);
	if (last !== undefined) {
		if (mode === "notify-seq") {
			await r.streams[node].notifyDeliverySeq(deliveryId, last.seq);
		} else if (mode === "publish-tail-gap" && batch.length >= 2) {
			await r.streams[node].publishEvents(deliveryId, [last]);
		} else {
			await r.streams[node].publishEvents(deliveryId, batch);
		}
	}
	return batch;
};

const syncCrossNodeNotify = async (r: StreamReal, sender: NodeId) => {
	if (!r.crossNode) return;
	const receiver: NodeId = sender === "A" ? "B" : "A";
	const arrived = Promise.withResolvers<void>();
	const off = r.streams[receiver].onControl((signal) => {
		if (signal.kind === "outbox.wakeup") arrived.resolve();
	});
	try {
		await r.streams[sender].publishControl({ kind: "outbox.wakeup" });
		await Promise.race([
			arrived.promise,
			new Promise((resolve) => setTimeout(resolve, 1_000)),
		]);
	} finally {
		off();
	}
};

const assertStreamInvariants = async (m: StreamModel) => {
	await eventually(() => {
		for (const sub of m.subs) {
			if (!sub.active) continue;
			const expectedLen = m.events[sub.roomIdx].length - sub.afterSeq;
			if (sub.received.length < expectedLen) return false;
		}
		return true;
	}, "active subscribers catch up to latest persisted seq");

	for (const sub of m.subs) {
		const canonical = m.events[sub.roomIdx];
		if (!sub.active) {
			assert.equal(
				sub.received.length,
				sub.countAtUnsub,
				`unsubscribed sub#${sub.id} received no events after unsubscribe`,
			);
			continue;
		}
		const expected = canonical.slice(sub.afterSeq);
		assert.equal(
			sub.received.length,
			expected.length,
			`sub#${sub.id} (room ${sub.roomIdx}, after=${sub.afterSeq}) delivered exact count without gaps or duplicates`,
		);
		for (let i = 0; i < expected.length; i += 1) {
			const actual = sub.received[i];
			const want = expected[i];
			assert.ok(actual && want);
			assert.equal(
				actual.seq,
				sub.afterSeq + i + 1,
				`sub#${sub.id} seq strictly monotonic at offset ${i}`,
			);
			assert.equal(
				actual.deliveryId,
				sub.deliveryId,
				`sub#${sub.id} receives only events from its own room`,
			);
			assert.deepEqual(
				actual,
				want,
				`sub#${sub.id} event at seq ${actual.seq} matches canonical persisted event`,
			);
		}
	}
};

const registerSubscription = (
	m: StreamModel,
	node: NodeId,
	roomIdx: 0 | 1,
	deliveryId: DeliveryId,
	afterSeq: number,
	unsubscribe: () => void,
	replay: TimelineEvent[][],
	live: TimelineEvent[],
): TrackedSub => {
	const received = [...replay.flat(), ...live];
	const tracked: TrackedSub = {
		id: m.nextSubId++,
		node,
		roomIdx,
		deliveryId,
		afterSeq,
		received,
		active: true,
		countAtUnsub: 0,
		unsubscribe,
	};
	m.subs.push(tracked);
	return tracked;
};

type StreamCommand = fc.AsyncCommand<StreamModel, StreamReal>;

const makeAppendCmd = (
	node: NodeId,
	roomIdx: 0 | 1,
	bodies: readonly string[],
	mode: DeliveryMode,
): StreamCommand => ({
	check: () => true,
	run: async (m, r) => {
		const effectiveNode: NodeId = r.crossNode ? node : "A";
		await appendAndDeliver(m, r, effectiveNode, roomIdx, bodies, mode);
		await assertStreamInvariants(m);
	},
	toString: () =>
		`Append(${node}, room=${roomIdx}, n=${bodies.length}, ${mode})`,
});

const makeSubscribeCmd = (
	node: NodeId,
	roomIdx: 0 | 1,
	cursorRatio: number,
): StreamCommand => ({
	check: (m) => m.subs.filter((s) => s.active).length < 6,
	run: async (m, r) => {
		const effectiveNode: NodeId = r.crossNode ? node : "A";
		const deliveryId = r.roomIds[roomIdx];
		const afterSeq = pickAfterSeq(m.events[roomIdx].length, cursorRatio);
		let tracked: TrackedSub | undefined;
		const earlyLive: TimelineEvent[] = [];
		const sub = r.streams[effectiveNode].subscribe(
			deliveryId,
			afterSeq,
			(event) => {
				if (tracked !== undefined) {
					tracked.received.push(event);
				} else {
					earlyLive.push(event);
				}
			},
		);
		const replay = await Array.fromAsync(sub.replay);
		assert.equal(
			earlyLive.length,
			0,
			"onEvent must not fire before replay completes",
		);
		tracked = registerSubscription(
			m,
			effectiveNode,
			roomIdx,
			deliveryId,
			afterSeq,
			sub.unsubscribe,
			replay,
			earlyLive,
		);
		await assertStreamInvariants(m);
	},
	toString: () =>
		`Subscribe(${node}, room=${roomIdx}, ratio=${cursorRatio.toFixed(2)})`,
});

const makeConcurrentSubscribeRaceCmd = (
	roomIdx: 0 | 1,
	cursorRatio: number,
	racingBatches: readonly (readonly string[])[],
	mode: DeliveryMode,
): StreamCommand => ({
	check: (m) => m.subs.filter((s) => s.active).length < 6,
	run: async (m, r) => {
		const deliveryId = r.roomIds[roomIdx];
		const afterSeq = pickAfterSeq(m.events[roomIdx].length, cursorRatio);
		const paused = r.pauseGateB.arm(deliveryId);
		let tracked: TrackedSub | undefined;
		const earlyLive: TimelineEvent[] = [];
		const sub = r.streams.B.subscribe(deliveryId, afterSeq, (event) => {
			if (tracked !== undefined) {
				tracked.received.push(event);
			} else {
				earlyLive.push(event);
			}
		});
		const replayPromise = Array.fromAsync(sub.replay);
		try {
			await paused.paused;
			for (const bodies of racingBatches) {
				await appendAndDeliver(m, r, "A", roomIdx, bodies, mode);
			}
			await syncCrossNodeNotify(r, "A");
		} finally {
			paused.release();
		}
		const replay = await replayPromise;
		assert.equal(
			earlyLive.length,
			0,
			"onEvent must not fire before replay completes during replay race",
		);
		tracked = registerSubscription(
			m,
			"B",
			roomIdx,
			deliveryId,
			afterSeq,
			sub.unsubscribe,
			replay,
			earlyLive,
		);
		await assertStreamInvariants(m);
	},
	toString: () =>
		`ConcurrentSubscribeRace(room=${roomIdx}, batches=${racingBatches.length}, ${mode})`,
});

const makeUnsubscribeCmd = (pickIdx: number): StreamCommand => ({
	check: (m) => m.subs.some((s) => s.active),
	run: async (m, _r) => {
		const active = m.subs.filter((s) => s.active);
		const target = active[pickIdx % active.length];
		assert.ok(target);
		target.unsubscribe();
		target.active = false;
		target.countAtUnsub = target.received.length;
		await assertStreamInvariants(m);
	},
	toString: () => `Unsubscribe(#${pickIdx})`,
});

const bodyArb = fc.string({ minLength: 1, maxLength: 24 });
const batchBodiesArb = fc.array(bodyArb, { minLength: 1, maxLength: 4 });
const modeArb = fc.constantFrom<DeliveryMode>(
	"publish-all",
	"notify-seq",
	"publish-tail-gap",
);
const roomIdxArb = fc.constantFrom(0 as const, 1 as const);
const nodeArb = fc.constantFrom<NodeId>("A", "B");
const cursorRatioArb = fc.double({ min: 0, max: 1, noNaN: true });

const streamCommandArb = fc.commands(
	[
		fc
			.tuple(nodeArb, roomIdxArb, batchBodiesArb, modeArb)
			.map(([node, roomIdx, bodies, mode]) =>
				makeAppendCmd(node, roomIdx, bodies, mode),
			),
		fc
			.tuple(nodeArb, roomIdxArb, cursorRatioArb)
			.map(([node, roomIdx, ratio]) => makeSubscribeCmd(node, roomIdx, ratio)),
		fc
			.tuple(
				roomIdxArb,
				cursorRatioArb,
				fc.array(fc.array(bodyArb, { minLength: 1, maxLength: 2 }), {
					minLength: 1,
					maxLength: 2,
				}),
				modeArb,
			)
			.map(([roomIdx, ratio, batches, mode]) =>
				makeConcurrentSubscribeRaceCmd(roomIdx, ratio, batches, mode),
			),
		fc.nat({ max: 8 }).map(makeUnsubscribeCmd),
	],
	{ maxCommands: 18 },
);

const insertTwoRooms = async (
	store: Store,
): Promise<{ roomIds: [DeliveryId, DeliveryId]; authorId: MemberId }> => {
	const authorId = nextMemberId();
	const roomIds: [DeliveryId, DeliveryId] = [
		nextDeliveryId(),
		nextDeliveryId(),
	];
	for (const id of roomIds) {
		await store.insertDelivery({
			id,
			title: "Stream PBT",
			brief: "",
			ownerId: authorId,
			createdAt: "2026-12-09T00:00:00.000Z",
			orgId: defaultOrgId,
		});
	}
	return { roomIds, authorId };
};

test("PBT 1 (SQLite LocalEventStream): interleaved appends, arbitrary Last-Event-ID subscribes, replay races, gap healing, and unsubscribes preserve gap-free monotonic delivery", async (t) => {
	const dir = makeTempDir("pupa-pbt-stream-sqlite-");
	const baseStore = await openSqliteStore(join(dir, "pupa.sqlite"));
	const { store: gatedStore, gate } = wrapStoreWithPauseGate(baseStore);
	t.after(() => baseStore.close());

	await fc.assert(
		fc.asyncProperty(streamCommandArb, async (cmds) => {
			const stream = createLocalEventStream({ store: gatedStore });
			const { roomIds, authorId } = await insertTwoRooms(baseStore);
			const model: StreamModel = {
				events: [[], []],
				nextSubId: 1,
				subs: [],
			};
			const real: StreamReal = {
				roomIds,
				authorId,
				stores: { A: baseStore, B: gatedStore },
				streams: { A: stream, B: stream },
				pauseGateB: gate,
				crossNode: false,
			};
			try {
				await fc.asyncModelRun(() => ({ model, real }), cmds);
				// Verify final state after one trailing append on both rooms so
				// unsubscribed handles stay silent and active ones stay gap-free.
				await appendAndDeliver(model, real, "A", 0, ["tail-0"], "publish-all");
				await appendAndDeliver(model, real, "A", 1, ["tail-1"], "notify-seq");
				await assertStreamInvariants(model);
			} finally {
				for (const sub of model.subs) {
					if (sub.active) sub.unsubscribe();
				}
				await stream.close();
			}
		}),
		pbtOptions("event-stream.local.stateful", { runs: 30 }),
	);
});

test("Historical bugs 3fae9ba & c702dbf (PBT): subscribe catches up events published/notified during paused eventsAfter replay and survives room churn without stale state", async (t) => {
	const dir = makeTempDir("pupa-pbt-stream-race-");
	const baseStore = await openSqliteStore(join(dir, "pupa.sqlite"));
	const { store: gatedStore, gate } = wrapStoreWithPauseGate(baseStore);
	const stream = createLocalEventStream({ store: gatedStore });
	t.after(async () => {
		await stream.close();
		await baseStore.close();
	});

	type RaceCase = {
		initialCount: number;
		afterSeq: number;
		racingCount: number;
		postCount: number;
		mode: DeliveryMode;
		churnBefore: boolean;
	};

	const raceArb: fc.Arbitrary<RaceCase> = fc
		.record({
			initialCount: fc.integer({ min: 0, max: 5 }),
			racingCount: fc.integer({ min: 1, max: 5 }),
			postCount: fc.integer({ min: 0, max: 4 }),
			mode: modeArb,
			churnBefore: fc.boolean(),
		})
		.chain((base) =>
			fc
				.integer({ min: 0, max: base.initialCount })
				.map((afterSeq): RaceCase => ({ ...base, afterSeq })),
		);

	await fc.assert(
		fc.asyncProperty(raceArb, async (spec) => {
			const authorId = nextMemberId();
			const deliveryId = nextDeliveryId();
			await baseStore.insertDelivery({
				id: deliveryId,
				title: "Race",
				brief: "",
				ownerId: authorId,
				createdAt: "2026-12-09T00:00:00.000Z",
				orgId: defaultOrgId,
			});

			const canonical: TimelineEvent[] = [];
			const pushBatch = async (
				count: number,
				label: string,
				mode: DeliveryMode,
			) => {
				if (count === 0) return;
				const base = canonical.length;
				const batch = Array.from({ length: count }, (_, i) =>
					makeEvent(deliveryId, authorId, base + i + 1, `${label}-${i}`),
				);
				await baseStore.insertEvents(batch);
				canonical.push(...batch);
				const last = batch.at(-1);
				assert.ok(last);
				if (mode === "notify-seq") {
					await stream.notifyDeliverySeq(deliveryId, last.seq);
				} else if (mode === "publish-tail-gap" && batch.length >= 2) {
					await stream.publishEvents(deliveryId, [last]);
				} else {
					await stream.publishEvents(deliveryId, batch);
				}
			};

			if (spec.churnBefore) {
				const tempSub = stream.subscribe(deliveryId, 0, () => {});
				tempSub.unsubscribe();
			}
			await pushBatch(spec.initialCount, "init", "publish-all");

			const paused = gate.arm(deliveryId);
			const live: TimelineEvent[] = [];
			const sub = stream.subscribe(deliveryId, spec.afterSeq, (ev) => {
				live.push(ev);
			});
			const replayPromise = Array.fromAsync(sub.replay);
			try {
				await paused.paused;
				await pushBatch(spec.racingCount, "race", spec.mode);
			} finally {
				paused.release();
			}
			const replay = (await replayPromise).flat();
			try {
				await pushBatch(spec.postCount, "post", spec.mode);
				const expected = canonical.slice(spec.afterSeq);
				await eventually(
					() => replay.length + live.length >= expected.length,
					"racing subscriber catches up all events",
				);
				const all = [...replay, ...live];
				assert.deepEqual(all, expected);
			} finally {
				sub.unsubscribe();
			}
		}),
		pbtOptions("event-stream.local.subscribe-race", {
			runs: 30,
			examples: [
				[
					{
						initialCount: 128,
						afterSeq: 3,
						racingCount: 3,
						postCount: 200,
						mode: "notify-seq",
						churnBefore: false,
					},
				],
				[
					{
						initialCount: 1,
						afterSeq: 0,
						racingCount: 1,
						postCount: 0,
						mode: "notify-seq",
						churnBefore: false,
					},
				],
				[
					{
						initialCount: 3,
						afterSeq: 1,
						racingCount: 3,
						postCount: 2,
						mode: "publish-tail-gap",
						churnBefore: true,
					},
				],
			],
		}),
	);
});

test("PBT 2 (PostgreSQL EventStream): cross-node catch-up, replay race via pg_notify, gap healing, and Last-Event-ID resume stay gap-free and monotonic", async (t) => {
	if (!hasTestPostgres) {
		t.skip("PUPA_TEST_ADMIN_URL is not set");
		return;
	}
	const databaseUrl = await createTestDatabase();
	const storeA = await openPostgresStore(databaseUrl);
	const rawStoreB = await openPostgresStore(databaseUrl);
	const { store: gatedStoreB, gate: gateB } = wrapStoreWithPauseGate(rawStoreB);
	const streamA = await createPostgresEventStream({
		databaseUrl,
		store: storeA,
		log: silent,
		nodeId: "pbt-node-a",
	});
	const streamB = await createPostgresEventStream({
		databaseUrl,
		store: gatedStoreB,
		log: silent,
		nodeId: "pbt-node-b",
	});
	t.after(async () => {
		await Promise.all([streamA.close(), streamB.close()]);
		await Promise.all([storeA.close(), rawStoreB.close()]);
	});

	await fc.assert(
		fc.asyncProperty(streamCommandArb, async (cmds) => {
			const { roomIds, authorId } = await insertTwoRooms(storeA);
			const model: StreamModel = {
				events: [[], []],
				nextSubId: 1,
				subs: [],
			};
			const real: StreamReal = {
				roomIds,
				authorId,
				stores: { A: storeA, B: rawStoreB },
				streams: { A: streamA, B: streamB },
				pauseGateB: gateB,
				crossNode: true,
			};
			try {
				await fc.asyncModelRun(() => ({ model, real }), cmds);
				await appendAndDeliver(
					model,
					real,
					"A",
					0,
					["pg-tail-0"],
					"publish-all",
				);
				await appendAndDeliver(
					model,
					real,
					"B",
					1,
					["pg-tail-1"],
					"notify-seq",
				);
				await assertStreamInvariants(model);
			} finally {
				for (const sub of model.subs) {
					if (sub.active) sub.unsubscribe();
				}
			}
		}),
		pbtOptions("event-stream.postgres.stateful", { runs: 20 }),
	);
});
