import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import fc from "fast-check";
import pg from "pg";
import type {
	EventBody,
	TimelineEvent,
} from "../../../../packages/contract/src/events.ts";
import {
	type MemberId,
	type MessageId,
	newId,
} from "../../../../packages/contract/src/ids.ts";
import { pbtOptions } from "../../../../packages/contract/src/pbt.ts";
import {
	emptyRoom,
	reduceRoom,
} from "../../../../packages/contract/src/room.ts";
import { Email } from "../../../../packages/contract/src/web-api.ts";
import { createLogger } from "../../../runtime/log.ts";
import {
	type DeliveryRecord,
	defaultOrgId,
	type Lane,
	StaleRoomLeaseError,
	type Store,
} from "../../store.ts";
import { openPostgresStore } from "../../store-postgres.ts";
import { openSqliteStore } from "../../store-sqlite.ts";
import { createTestDatabase } from "../../test-postgres.ts";
import { openRoom } from "./room.ts";
import { openRooms, type Rooms } from "./rooms.ts";

const hasPg = Boolean(process.env.PUPA_TEST_ADMIN_URL?.trim());
const silent = createLogger(() => {});
const baseClock = Date.UTC(2026, 11, 9);
const tempDirs: string[] = [];
after(() => {
	for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

const openTempSqlite = () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-pbt-"));
	tempDirs.push(dir);
	return openSqliteStore(join(dir, "pupa.sqlite"));
};

const testBoth = (
	name: string,
	sqlN: number,
	pgN: number,
	fn: (
		k: "sqlite" | "postgres",
		n: number,
		a: Store,
		b: Store,
	) => Promise<void>,
) => {
	test(`${name} (SQLite)`, async (t) => {
		const s = await openTempSqlite();
		t.after(() => s.close());
		await fn("sqlite", sqlN, s, s);
	});
	test(`${name} (PostgreSQL)`, async (t) => {
		if (!hasPg) return t.skip("PUPA_TEST_ADMIN_URL is not set");
		const url = await createTestDatabase();
		const [a, b] = await Promise.all([
			openPostgresStore(url),
			openPostgresStore(url),
		]);
		t.after(() => Promise.all([a.close(), b.close()]));
		await fn("postgres", pgN, a, b);
	});
};

class RollbackErr extends Error {
	override name = "RollbackErr";
}

type Gw = "A" | "B";
const gwArb = fc.constantFrom<Gw>("A", "B");
const bitArb = fc.constantFrom(0 as const, 1 as const);
const clk = () => baseClock;
const fold = (evs: readonly TimelineEvent[]) =>
	evs.reduce(reduceRoom, emptyRoom);
const iso = (ms: number) => new Date(ms).toISOString();
const atMs = (dt = 0) => iso(baseClock + dt);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const msg = (
	authorId: MemberId,
	body: string,
	id = newId.message(),
): EventBody => ({
	kind: "message.posted",
	message: { id, authorId, body, mentions: [] },
});
const evAt = (d: DeliveryRecord, seq: number, at: string): TimelineEvent => ({
	deliveryId: d.id,
	seq,
	at,
	...msg(d.ownerId, `e-${seq}`),
});
const seedRoom = async (s: Store, ms: number, ownerId = newId.member()) => {
	const d: DeliveryRecord = {
		id: newId.delivery(),
		title: "PBT",
		brief: "",
		ownerId,
		createdAt: iso(ms),
		orgId: defaultOrgId,
	};
	await s.insertDelivery(d);
	return d;
};
const openGw = (
	store: Store,
	holderId: string,
	now: () => number,
	snapshotEveryEvents = 50,
	leaseTtlMs = 1_500,
) =>
	openRooms({
		store,
		log: silent,
		holderId,
		leaseTtlMs,
		snapshotEveryEvents,
		idleEvictMs: 100,
		evictSweepMs: 0,
		reconcileStartup: false,
		now,
	});
const intercept = (s: Store, over: Partial<Store>): Store =>
	new Proxy(s, {
		get: (t, p, r) =>
			p in over ? over[p as keyof Store] : Reflect.get(t, p, r),
	});

// --- PBT 1: Multi-gateway Room Actor (3fae9ba, bea9c27, e27f0b3) ---
type EvKind = "msg" | "ctx" | "run";
const kindArb = fc.constantFrom<EvKind>("msg", "ctx", "run");
const batchArb = fc.array(kindArb, { minLength: 1, maxLength: 3 });
const ctxFields = ["focus", "goal", "summary"] as const;

const mkBodies = (kinds: readonly EvKind[], authorId: MemberId, tag: number) =>
	kinds.flatMap((k, i): EventBody[] => {
		if (k === "msg") return [msg(authorId, `m-${tag}-${i}`)];
		if (k === "ctx") {
			const field = ctxFields[(tag + i) % 3] ?? "focus";
			const patches = [{ op: "set" as const, field, value: `v-${tag}-${i}` }];
			return [{ kind: "context.patched", authorId, patches }];
		}
		const mId = newId.message();
		const run = { id: newId.run(), agentId: authorId, triggerMessageId: mId };
		return [msg(authorId, `r-${tag}-${i}`, mId), { kind: "run.queued", run }];
	});

type LeaseRec = { holderId: string; epoch: number };
type ActorModel = {
	seq: number;
	tag: number;
	clock: number;
	warm: Record<Gw, boolean>;
	usedAt: Record<Gw, number>;
	seen: Map<string, LeaseRec>;
	cur: LeaseRec | undefined;
	checkCold: boolean;
};
type ActorReal = {
	del: DeliveryRecord;
	storeA: Store;
	storeB: Store;
	rooms: Record<Gw, Rooms>;
	getClock: () => number;
	setClock: (ms: number) => void;
};

const staleOf = (m: ActorModel) =>
	[...m.seen.values()].filter(
		(c) => !m.cur || c.epoch < m.cur.epoch || c.holderId !== m.cur.holderId,
	);

const verifyActor = async (m: ActorModel, r: ActorReal, coldCheck = false) => {
	const l = await r.storeA.roomLease(r.del.id);
	if (!l || l.holderId === "") m.cur = undefined;
	else {
		const rec = { holderId: l.holderId.replace(/^idle:/, ""), epoch: l.epoch };
		m.seen.set(`${rec.holderId}|${rec.epoch}`, rec);
		m.cur = rec;
	}
	const evs = await r.storeA.eventsAfter(r.del.id, 0);
	assert.equal(evs.length, m.seq);
	for (let i = 0; i < evs.length; i += 1) assert.equal(evs[i]?.seq, i + 1);
	const snap = await r.storeA.roomSnapshot(r.del.id);
	if (snap) {
		assert.ok(snap.seq >= 1 && snap.seq <= m.seq);
		assert.deepEqual(snap.state, fold(evs.slice(0, snap.seq)));
	}
	if (coldCheck) {
		const cold = await openRoom({
			store: r.storeB,
			delivery: r.del,
			holderId: "cold",
			now: r.getClock,
		});
		assert.equal(cold.replayedEventsCount(), evs.length - (snap?.seq ?? 0));
		assert.deepEqual(cold.state(), fold(evs));
		await cold.passivate();
	}
	assert.equal(r.rooms.A.peek(r.del.id) !== undefined, m.warm.A);
	assert.equal(r.rooms.B.peek(r.del.id) !== undefined, m.warm.B);
};

const activateSynced = async (gw: Gw, m: ActorModel, r: ActorReal) => {
	const wasCold = !m.warm[gw];
	const snap = wasCold ? await r.storeA.roomSnapshot(r.del.id) : undefined;
	const room = await r.rooms[gw].activate(r.del.id);
	assert.ok(room);
	m.warm[gw] = true;
	m.usedAt[gw] = m.clock;
	const evs = await r.storeA.eventsAfter(r.del.id, 0);
	assert.equal(room.state().lastSeq, m.seq);
	assert.deepEqual(room.state(), fold(evs));
	if (wasCold)
		assert.equal(room.replayedEventsCount(), evs.length - (snap?.seq ?? 0));
	return room;
};

const mkCmd = (
	label: string,
	run: (m: ActorModel, r: ActorReal) => Promise<void>,
	check: (m: Readonly<ActorModel>) => boolean = () => true,
): fc.AsyncCommand<ActorModel, ActorReal> => ({
	check,
	run: async (m, r) => {
		m.checkCold = false;
		await run(m, r);
		await verifyActor(m, r, m.checkCold);
	},
	toString: () => label,
});

const burstOpArb = fc.tuple(
	gwArb,
	fc.array(kindArb, { minLength: 1, maxLength: 2 }),
	fc.boolean(),
);
const actorCmds = fc.commands(
	[
		fc.tuple(gwArb, batchArb).map(([gw, kinds]) =>
			mkCmd(`Append${gw}`, async (m, r) => {
				const room = await activateSynced(gw, m, r);
				const bodies = mkBodies(kinds, r.del.ownerId, ++m.tag);
				const out = await room.append((st) => {
					assert.equal(st.lastSeq, m.seq);
					return bodies;
				});
				assert.equal(out.length, bodies.length);
				m.seq += out.length;
				m.usedAt[gw] = m.clock;
			}),
		),
		gwArb.map((gw) =>
			mkCmd(
				`WarmRead(${gw})`,
				async (m, r) => {
					await activateSynced(gw, m, r);
				},
				(m) => m.warm[gw],
			),
		),
		fc.tuple(gwArb, batchArb, fc.boolean()).map(([gw, kinds, doAppend]) =>
			mkCmd(`Rollback(${gw},${doAppend})`, async (m, r) => {
				const room = await activateSynced(gw, m, r);
				const before = m.seq;
				await assert.rejects(
					room.transaction(async () => {
						assert.equal(room.state().lastSeq, before);
						if (doAppend)
							await room.append(mkBodies(kinds, r.del.ownerId, ++m.tag));
						throw new RollbackErr("injected");
					}),
					RollbackErr,
				);
				m.usedAt[gw] = m.clock;
				assert.equal(room.state().lastSeq, before);
				await room.transaction(async () =>
					assert.equal(room.state().lastSeq, before),
				);
			}),
		),
		fc.array(burstOpArb, { minLength: 2, maxLength: 3 }).map((ops) =>
			mkCmd(`Burst(${ops.length})`, async (m, r) => {
				const settled = await Promise.allSettled(
					ops.map(async ([gw, kinds, fail]) => {
						const room = await r.rooms[gw].activate(r.del.id);
						assert.ok(room);
						const bodies = mkBodies(kinds, r.del.ownerId, ++m.tag);
						return room.transaction(async () => {
							const evs = await r.storeA.eventsAfter(r.del.id, 0);
							assert.equal(room.state().lastSeq, evs.length);
							await room.append(bodies);
							if (fail) throw new RollbackErr("burst");
							return bodies.length;
						});
					}),
				);
				for (const [i, st] of settled.entries()) {
					const op = ops[i];
					assert.ok(op);
					m.warm[op[0]] = true;
					m.usedAt[op[0]] = m.clock;
					if (op[2]) {
						assert.ok(
							st.status === "rejected" && st.reason instanceof RollbackErr,
						);
					} else {
						assert.equal(st.status, "fulfilled");
						m.seq += st.value;
					}
				}
			}),
		),
		gwArb.map((gw) =>
			mkCmd(`Evict(${gw})`, async (m, r) => {
				const due = m.warm[gw] && m.clock - m.usedAt[gw] >= 100;
				assert.equal(await r.rooms[gw].evictIdle(m.clock), due ? 1 : 0);
				if (due) m.warm[gw] = false;
				m.checkCold = due;
			}),
		),
		fc.constantFrom(20, 60, 120, 1_600).map((dt) =>
			mkCmd(`Clock(+${dt})`, async (m, r) => {
				m.clock += dt;
				r.setClock(m.clock);
			}),
		),
		fc.nat({ max: 8 }).map((pick) =>
			mkCmd(
				`StaleEpoch(#${pick})`,
				async (m, r) => {
					const cands = staleOf(m);
					const stale = cands[pick % cands.length];
					assert.ok(stale);
					const before = await r.storeA.eventsAfter(r.del.id, 0);
					const s = stale.holderId === "gw-a" ? r.storeA : r.storeB;
					const events = [evAt(r.del, m.seq + 1, iso(m.clock))];
					await assert.rejects(
						s.appendRoomEvents({
							deliveryId: r.del.id,
							holderId: stale.holderId,
							epoch: stale.epoch,
							events,
						}),
						StaleRoomLeaseError,
					);
					assert.deepEqual(await r.storeA.eventsAfter(r.del.id, 0), before);
				},
				(m) => staleOf(m).length > 0,
			),
		),
	],
	{ maxCommands: 16 },
);

// Historical repros: e27f0b3 (cold sync), 3fae9ba (delayed park), bea9c27 (PG row lock)
const verifyRepros = async (
	kind: "sqlite" | "postgres",
	a: Store,
	b: Store,
) => {
	const d1 = await seedRoom(a, baseClock);
	let arm = false;
	const p1 = Promise.withResolvers<void>();
	const g1 = Promise.withResolvers<void>();
	const bCold = intercept(b, {
		eventsAfter: async (id, seq) => {
			const rows = await b.eventsAfter(id, seq);
			if (arm && id === d1.id) {
				arm = false;
				p1.resolve();
				await g1.promise;
			}
			return rows;
		},
	});
	const [rA, rB] = await Promise.all([
		openGw(a, "ca", clk),
		openGw(bCold, "cb", clk),
	]);
	try {
		const roomA = await rA.activate(d1.id);
		assert.ok(roomA);
		await roomA.append([msg(d1.ownerId, "init")]);
		arm = true;
		const pB = rB.activate(d1.id);
		await p1.promise;
		await roomA.append([msg(d1.ownerId, "r1"), msg(d1.ownerId, "r2")]);
		g1.resolve();
		const roomB = await pB;
		assert.equal(roomB?.state().lastSeq, 3);
		assert.deepEqual(roomB?.state(), fold(await a.eventsAfter(d1.id, 0)));
	} finally {
		g1.resolve();
		await Promise.all([rA.close(), rB.close()]);
	}

	if (kind === "sqlite") {
		const d2 = await seedRoom(a, baseClock);
		let delayPark = true;
		let probe = false;
		let stolen: unknown = "unchecked";
		const p2 = Promise.withResolvers<void>();
		const g2 = Promise.withResolvers<void>();
		const w = intercept(a, {
			parkRoomLease: async (id, h, e) => {
				if (delayPark) {
					delayPark = false;
					p2.resolve();
					await g2.promise;
				}
				return a.parkRoomLease(id, h, e);
			},
			transaction: async <T>(lane: Lane, work: () => Promise<T>) => {
				if (probe && lane === d2.id) {
					probe = false;
					stolen = await a.acquireRoomLease(d2.id, "gw-b", atMs(), atMs(5_000));
				}
				return a.transaction(lane, work);
			},
		});
		const rooms = await openGw(w, "gw-a", clk, 50, 5_000);
		try {
			const room = await rooms.activate(d2.id);
			assert.ok(room);
			const t1 = room.transaction(async () => {});
			await p2.promise;
			probe = true;
			const t2 = room.transaction(() => room.append([msg(d2.ownerId, "ok")]));
			g2.resolve();
			await Promise.all([t1, t2]);
			assert.equal(stolen, undefined);
			assert.equal((await a.eventsAfter(d2.id, 0)).length, 1);
		} finally {
			g2.resolve();
			await rooms.close();
		}
		return;
	}

	const d3 = await seedRoom(a, baseClock);
	const l1 = await a.acquireRoomLease(d3.id, "gw-a", atMs(), atMs(1_000));
	assert.ok(l1);
	let gotL2 = false;
	let l2: Promise<{ epoch: number } | undefined> | undefined;
	await a.transaction(d3.id, async () => {
		const events = [evAt(d3, 1, atMs(100))];
		await a.appendRoomEvents({
			deliveryId: d3.id,
			holderId: "gw-a",
			epoch: l1.epoch,
			events,
		});
		l2 = b
			.acquireRoomLease(d3.id, "gw-b", atMs(5_000), atMs(10_000))
			.then((v) => {
				gotL2 = true;
				return v;
			});
		await wait(40);
		assert.equal(gotL2, false);
	});
	assert.equal((await l2)?.epoch, 2);
	assert.equal((await b.eventsAfter(d3.id, 0)).length, 1);
};

testBoth(
	"PBT 1: multi-gateway room actors preserve seq, rollback, warm/cold sync, fencing, and snapshots",
	25,
	20,
	async (kind, runs, storeA, storeB) => {
		await verifyRepros(kind, storeA, storeB);
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 2, max: 4 }),
				actorCmds,
				async (snapEvery, cmds) => {
					let clock = baseClock;
					const now = () => clock;
					const [roomsA, roomsB] = await Promise.all([
						openGw(storeA, "gw-a", now, snapEvery),
						openGw(storeB, "gw-b", now, snapEvery),
					]);
					try {
						const del = await seedRoom(storeA, clock);
						const roomA = await roomsA.activate(del.id);
						assert.ok(roomA);
						await roomA.append([msg(del.ownerId, "seed")]);
						const model: ActorModel = {
							seq: 1,
							tag: 0,
							clock,
							warm: { A: true, B: false },
							usedAt: { A: clock, B: 0 },
							seen: new Map(),
							cur: undefined,
							checkCold: false,
						};
						const real: ActorReal = {
							del,
							storeA,
							storeB,
							rooms: { A: roomsA, B: roomsB },
							getClock: now,
							setClock: (ms) => {
								clock = ms;
							},
						};
						await verifyActor(model, real);
						await fc.asyncModelRun(() => ({ model, real }), cmds);
						await verifyActor(model, real, true);
					} finally {
						await Promise.all([roomsA.close(), roomsB.close()]);
					}
				},
			),
			pbtOptions(`room-actor.multi-gateway.${kind}`, { runs }),
		);
	},
);

// --- PBT 2 (24e25ff): clientMessageId Idempotency ---
type PostOp = readonly [0 | 1, 0 | 1, number | undefined, Gw, boolean];
const postWavesArb = fc.array(
	fc.array(
		fc.tuple(
			bitArb,
			bitArb,
			fc.constantFrom(undefined, 0, 1, 2),
			gwArb,
			fc.boolean(),
		),
		{ minLength: 1, maxLength: 4 },
	),
	{ minLength: 1, maxLength: 8 },
);
const idemEx: PostOp[][] = [
	[[0, 0, 0, "A", true]],
	[
		[0, 0, 0, "A", false],
		[0, 0, 0, "B", false],
		[0, 1, 0, "A", false],
		[1, 0, 0, "B", false],
	],
	[
		[0, 0, 0, "B", true],
		[0, 0, undefined, "A", false],
		[0, 0, undefined, "B", false],
	],
];

const runIdemWaves = async (
	a: Store,
	b: Store,
	waves: readonly (readonly PostOp[])[],
) => {
	const [rA, rB] = await Promise.all([
		openGw(a, "gw-a", clk),
		openGw(b, "gw-b", clk),
	]);
	try {
		const authors = [newId.member(), newId.member()] as const;
		const cids = [
			newId.clientMessage(),
			newId.clientMessage(),
			newId.clientMessage(),
		] as const;
		const dels = [
			await seedRoom(a, baseClock, authors[0]),
			await seedRoom(a, baseClock, authors[0]),
		] as const;
		const committed = new Map<string, MessageId>();
		const rolledBack = new Map<string, readonly [0 | 1, 0 | 1, number]>();
		const plainIds = new Set<MessageId>();
		let n = 0;
		const keyOf = (rIdx: 0 | 1, aIdx: 0 | 1, cIdx: number) => {
			const clientMessageId = cids[cIdx];
			assert.ok(clientMessageId);
			return {
				deliveryId: dels[rIdx].id,
				authorId: authors[aIdx],
				clientMessageId,
			};
		};
		const post = async (op: PostOp): Promise<MessageId | null> => {
			const [rIdx, aIdx, cIdx, gw, fail] = op;
			const s = gw === "A" ? a : b;
			const key = cIdx === undefined ? undefined : keyOf(rIdx, aIdx, cIdx);
			const dup = key ? await s.messageByClientId(key) : undefined;
			if (dup) return dup;
			const room = await (gw === "A" ? rA : rB).activate(dels[rIdx].id);
			assert.ok(room);
			try {
				return await room.transaction(async () => {
					const mId = newId.message();
					const holder = key ? await s.claimClientMessageId(key, mId) : mId;
					if (holder !== mId) return holder;
					if (fail) throw new RollbackErr("post-claim");
					await room.append([msg(authors[aIdx], `b-${++n}`, mId)]);
					return mId;
				});
			} catch (err) {
				if (err instanceof RollbackErr) return null;
				throw err;
			}
		};
		for (const wave of waves) {
			for (const [i, id] of (await Promise.all(wave.map(post))).entries()) {
				const op = wave[i];
				assert.ok(op);
				const [rIdx, aIdx, cIdx, , fail] = op;
				if (!fail) assert.ok(id);
				if (cIdx === undefined) {
					assert.equal(id !== null, !fail);
					if (id) {
						assert.equal(plainIds.has(id), false);
						plainIds.add(id);
					}
					continue;
				}
				const k = `${rIdx}:${aIdx}:${cIdx}`;
				if (id) {
					const prev = committed.get(k);
					if (prev) assert.equal(id, prev);
					else committed.set(k, id);
					rolledBack.delete(k);
				} else if (!committed.has(k)) rolledBack.set(k, [rIdx, aIdx, cIdx]);
			}
		}
		for (const [k, [rIdx, aIdx, cIdx]] of rolledBack) {
			assert.equal(
				await a.messageByClientId(keyOf(rIdx, aIdx, cIdx)),
				undefined,
			);
			const id = await post([rIdx, aIdx, cIdx, "A", false]);
			assert.ok(id);
			committed.set(k, id);
		}
		const stored = (
			await Promise.all(dels.map((d) => a.eventsAfter(d.id, 0)))
		).flatMap((evs) =>
			evs.map((ev, i) => {
				assert.equal(ev.seq, i + 1);
				assert.equal(ev.kind, "message.posted");
				return ev.message.id;
			}),
		);
		const expected = new Set<MessageId>([...committed.values(), ...plainIds]);
		assert.equal(expected.size, committed.size + plainIds.size);
		assert.equal(stored.length, expected.size);
		assert.deepEqual(new Set(stored), expected);
	} finally {
		await Promise.all([rA.close(), rB.close()]);
	}
};

testBoth(
	"PBT 2 (bug 24e25ff): clientMessageId exact-once, retry identity, rollback reuse, isolation",
	30,
	20,
	(kind, runs, a, b) =>
		fc.assert(
			fc.asyncProperty(postWavesArb, (waves) => runIdemWaves(a, b, waves)),
			pbtOptions(`room-actor.client-message-id.${kind}`, {
				runs,
				examples: [[idemEx]],
			}),
		),
);

// --- PBT 3 (5993363): createInitialAdmin Concurrent Race ---
const runAdminBurst = async (
	stores: readonly Store[],
	k: number,
	dupEmail: boolean,
) => {
	const at = atMs();
	const primary = stores[0];
	assert.ok(primary);
	await primary.registerSetupCode("gw-a", "123456", at);
	const cands = Array.from({ length: k }, (_, i) => ({
		user: {
			id: newId.user(),
			email: Email.parse(dupEmail ? "admin@example.com" : `a-${i}@example.com`),
			displayName: `A${i}`,
			isAdmin: true,
		},
		passwordHash: `h-${i}`,
	}));
	const res = await Promise.all(
		cands.map((acc, i) => {
			const s = stores[i % stores.length];
			assert.ok(s);
			return s.createInitialAdmin(acc, at);
		}),
	);
	assert.equal(res.filter(Boolean).length, 1);
	assert.equal(res.filter((ok) => !ok).length, k - 1);
	const winner = cands[res.indexOf(true)]?.user;
	assert.ok(winner);
	assert.deepEqual(
		(await primary.users()).map((u) => [u.id, u.isAdmin]),
		[[winner.id, true]],
	);
	assert.deepEqual(await primary.activeSetupCodes(at), []);
	assert.equal(
		(await primary.orgsOf(winner.id)).some(
			(org) => org.id === defaultOrgId && org.role === "owner",
		),
		true,
	);
};

const assertAdminPbt = (
	label: string,
	runs: number,
	run: (k: number, dup: boolean) => Promise<void>,
) =>
	fc.assert(
		fc.asyncProperty(fc.integer({ min: 2, max: 6 }), fc.boolean(), run),
		pbtOptions(label, {
			runs,
			examples: [
				[2, false],
				[6, true],
			],
		}),
	);

test("PBT 3 (SQLite, bug 5993363): concurrent k in [2..6] initial admin setups elect one admin", () =>
	assertAdminPbt("room-actor.initial-admin.sqlite", 25, async (k, dup) => {
		const s = await openTempSqlite();
		try {
			await runAdminBurst([s], k, dup);
		} finally {
			await s.close();
		}
	}));

test("PBT 3 (PostgreSQL, bug 5993363): concurrent cross-gateway k in [2..6] initial admin setups elect one admin", async (t) => {
	if (!hasPg) return t.skip("PUPA_TEST_ADMIN_URL is not set");
	const url = await createTestDatabase();
	const [a, b] = await Promise.all([
		openPostgresStore(url),
		openPostgresStore(url),
	]);
	const cleaner = new pg.Client({ connectionString: url });
	await cleaner.connect();
	t.after(async () => {
		await cleaner.end();
		await Promise.all([a.close(), b.close()]);
	});
	await assertAdminPbt(
		"room-actor.initial-admin.postgres",
		20,
		async (k, dup) => {
			await cleaner.query(
				"DELETE FROM sessions; DELETE FROM org_members; DELETE FROM users; DELETE FROM cluster_setup;",
			);
			await runAdminBurst([a, b], k, dup);
		},
	);
});
