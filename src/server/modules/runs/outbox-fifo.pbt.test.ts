import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import fc from "fast-check";
import { Handle } from "../../../../packages/contract/src/events.ts";
import {
	DeliveryId,
	MachineConnectionId,
	MachineId,
	MemberId,
	MessageId,
	RunId,
	UserId,
} from "../../../../packages/contract/src/ids.ts";
import { pbtOptions } from "../../../../packages/contract/src/pbt.ts";
import { defaultClaudePermissions } from "../../../../packages/contract/src/permissions.ts";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import {
	contractVersion,
	version,
} from "../../../../packages/contract/src/version.ts";
import { Email, type User } from "../../../../packages/contract/src/web-api.ts";
import { createLogger } from "../../../runtime/log.ts";
import { createLocalEventStream } from "../../event-stream.ts";
import { defaultOrgId, type Store } from "../../store.ts";
import { openPostgresStore } from "../../store-postgres.ts";
import { createTestDatabase } from "../../test-postgres.ts";
import { createDirectoryObjectStore } from "../images/object-store.ts";
import { openRooms, type Rooms } from "../rooms/rooms.ts";
import {
	createDurableRunCoordinator,
	type DurableRunCoordinator,
} from "./durable-runs.ts";
import type { DurableRunInsert, DurableRunRecord } from "./rows.ts";

const log = createLogger(() => {});
const pullContract = String(contractVersion.machine);
const machineVer = version(contractVersion.machine);
const baseMs = Date.parse("2026-12-09T00:00:00.000Z");
const graceMs = 10_000;
const leaseTtlMs = 4_000;
const iso = (ms: number) => new Date(ms).toISOString();
const id = <T>(prefix: string, n: number, schema: { parse(v: unknown): T }) =>
	schema.parse(`${prefix}_${n.toString(36).padStart(16, "0")}`);
const ids = {
	user: (n: number) => id("usr", n, UserId),
	delivery: (n: number) => id("dlv", n, DeliveryId),
	member: (n: number) => id("mem", n, MemberId),
	message: (n: number) => id("msg", n, MessageId),
	run: (n: number) => id("run", n, RunId),
	machine: (n: number) => id("mch", n, MachineId),
	conn: (n: number) => id("mcn", n, MachineConnectionId),
};
const agentOf = (a: "A" | "B") => (a === "A" ? ids.member(10) : ids.member(20));
type EpochMode = "cur" | "prev" | "next";
const epochArb = fc.constantFrom<EpochMode>("cur", "cur", "prev", "next");
const pickEpoch = (cur: number, m: EpochMode) =>
	m === "cur" ? cur : m === "prev" ? Math.max(0, cur - 1) : cur + 1;
const isFenced = (b: DurableRunRecord, epoch: number) =>
	b.status === "finished" ||
	b.cancelRequested ||
	b.reranPending ||
	(b.leaseEpoch > 0 && epoch !== b.leaseEpoch);

const seedMachine = async (
	store: Store,
	at: string,
	connId: MachineConnectionId,
) => {
	const user: User = {
		id: ids.user(1),
		email: Email.parse("fifo@example.com"),
		displayName: "Fifo",
		isAdmin: true,
	};
	await store.insertUser({ user, passwordHash: "u" }, at);
	const machineId = ids.machine(1);
	await store.insertMachine(
		{ id: machineId, ownerId: user.id, name: "Fifo-Box", createdAt: at },
		`tok_${machineId}`,
	);
	await store.heartbeatMachine({
		id: machineId,
		connectionId: connId,
		register: true,
		contractVersion: pullContract,
		programs: readyReport(),
		at,
	});
	return { user, machineId };
};

const agentJoined = (a: "A" | "B", machineId: MachineId) => ({
	kind: "member.joined" as const,
	member: {
		id: agentOf(a),
		kind: "agent" as const,
		handle: Handle.parse(a === "A" ? "alpha" : "beta"),
		displayName: a,
		agent: {
			runner: "claude-code" as const,
			model: "claude-sonnet-5-5" as const,
			permissions: defaultClaudePermissions,
			host: { kind: "machine" as const, machineId, machineName: "Fifo-Box" },
		},
	},
});

const queuedEvents = (
	runId: RunId,
	agentId: MemberId,
	msgId: MessageId,
	authorId: MemberId,
	body: string,
) => [
	{
		kind: "message.posted" as const,
		message: { id: msgId, authorId, body, mentions: [agentId] },
	},
	{
		kind: "run.queued" as const,
		run: { id: runId, agentId, triggerMessageId: msgId },
	},
];

type TrackedRun = {
	id: RunId;
	agent: "A" | "B";
	queuedSeq: number;
	ins: DurableRunInsert;
	outboxDone: boolean;
	maxEpoch: number;
	cancelledBeforeFinish: boolean;
};

type Model = {
	runs: TrackedRun[];
	conn: number | null;
	lastSeenMs: number;
	clockMs: number;
	serial: number;
};

type Real = {
	store: Store;
	rooms: Rooms;
	coord: DurableRunCoordinator;
	deliveryId: DeliveryId;
	machineId: MachineId;
	ownerId: MemberId;
	conns: readonly [MachineConnectionId, MachineConnectionId];
	setClock: (ms: number) => void;
};

type Op =
	| ["enqueue", "A" | "B"]
	| ["drainRandom", number, boolean]
	| ["claimPull", number, number]
	| ["renewLease", number, EpochMode, boolean]
	| ["cancelRun", number]
	| ["recordStep", number, EpochMode, -1 | 0 | 1]
	| ["settleRun", number, EpochMode, "replied" | "failed"]
	| ["disconnect", number]
	| ["heartbeat", number, boolean, number]
	| ["advanceClock", number]
	| ["expireLeases"];

const assertAllInvariants = async (m: Model, r: Real) => {
	const at = iso(m.clockMs);
	const events = await r.store.eventsAfter(r.deliveryId, 0);
	const rows = new Map<RunId, DurableRunRecord | undefined>();
	for (const run of m.runs) {
		const row = await r.store.durableRun(run.id);
		rows.set(run.id, row);
		if (row) {
			assert.ok(row.leaseEpoch >= run.maxEpoch, "lease_epoch regressed");
			run.maxEpoch = row.leaseEpoch;
			if (row.status === "leased")
				assert.ok(row.leaseHolder && row.leaseEpoch > 0);
		}
		const finishes = events.filter(
			(e) => e.kind === "run.finished" && e.runId === run.id,
		);
		assert.ok(finishes.length <= 1, `duplicate run.finished for ${run.id}`);
		const f = finishes[0];
		if (run.cancelledBeforeFinish && f?.kind === "run.finished") {
			assert.equal(
				f.outcome.kind,
				"cancelled",
				`cancelled ${run.id} settled as ${f.outcome.kind}`,
			);
		}
		if (f?.kind === "run.finished" && f.outcome.kind !== "cancelled" && row) {
			assert.equal(
				row.cancelRequested,
				false,
				`${run.id} finished as ${f.outcome.kind} with cancel_requested=true`,
			);
		}
	}
	const heads = new Map<"A" | "B", TrackedRun | undefined>();
	for (const agent of ["A", "B"] as const) {
		const ordered = m.runs
			.filter((x) => x.agent === agent)
			.sort((a, b) => a.queuedSeq - b.queuedSeq);
		assert.ok(
			ordered.filter((x) => rows.get(x.id)?.status === "leased").length <= 1,
		);
		const headIdx = ordered.findIndex(
			(x) => rows.get(x.id)?.status !== "finished",
		);
		if (headIdx < 0) continue;
		const head = ordered[headIdx];
		heads.set(agent, head);
		for (const later of ordered.slice(headIdx + 1)) {
			const row = rows.get(later.id);
			assert.ok(
				!row || (row.status !== "leased" && row.leaseEpoch === 0),
				`FIFO violated for ${agent}: seq=${later.queuedSeq} before seq=${head?.queuedSeq}`,
			);
			assert.equal(
				events.some((e) => e.kind === "run.started" && e.runId === later.id),
				false,
				`later run ${later.id} started before ${head?.id}`,
			);
		}
	}
	const hA = heads.get("A");
	const hB = heads.get("B");
	const rA = hA ? rows.get(hA.id) : undefined;
	const rB = hB ? rows.get(hB.id) : undefined;
	if (
		m.conn !== null &&
		hA &&
		(!rA || rA.status === "leased" || rA.status === "waiting") &&
		hB &&
		rB?.status === "queued" &&
		!rB.cancelRequested &&
		(!rB.graceDeadline || rB.graceDeadline > at)
	) {
		const peeked = await r.store.peekClaimableMachineRuns({
			machineId: r.machineId,
			readyRunners: ["claude-code"],
			limit: 4,
			nowIso: at,
		});
		assert.ok(
			peeked.some((c) => c.id === hB.id),
			"blocking A blocked B",
		);
	}
};

const execOp = async (op: Op, m: Model, r: Real) => {
	const at = iso(m.clockMs);
	const pick = async (slot: number) => {
		const t = m.runs[slot % m.runs.length];
		const b = t ? await r.store.durableRun(t.id) : undefined;
		return t && b ? { t, b } : undefined;
	};
	switch (op[0]) {
		case "enqueue": {
			const n = m.serial++;
			const msgId = ids.message(n);
			const runId = ids.run(n);
			const agentId = agentOf(op[1]);
			await r.rooms.withRoom(r.deliveryId, (room) =>
				room.append(queuedEvents(runId, agentId, msgId, r.ownerId, `t${n}`)),
			);
			const q = (await r.store.eventsAfter(r.deliveryId, 0)).find(
				(e) => e.kind === "run.queued" && e.run.id === runId,
			);
			assert.ok(q);
			m.runs.push({
				id: runId,
				agent: op[1],
				queuedSeq: q.seq,
				ins: {
					id: runId,
					deliveryId: r.deliveryId,
					agentId,
					triggerMessageId: msgId,
					queuedSeq: q.seq,
					hostKind: "machine",
					machineId: r.machineId,
					machineName: "Fifo-Box",
					runner: "claude-code",
					createdAt: at,
				},
				outboxDone: false,
				maxEpoch: 0,
				cancelledBeforeFinish: false,
			});
			break;
		}
		case "drainRandom": {
			const pending = m.runs.filter((x) => !x.outboxDone);
			const t = pending[op[1] % pending.length];
			if (!t) break;
			if (op[2])
				await r.store.claimOutbox("stalled", at, iso(m.clockMs + 3_000), 1);
			const inserted = await r.store.insertDurableRun(t.ins);
			await r.store.completeOutbox(`obx_run_${t.id}`, at);
			if (
				t.cancelledBeforeFinish &&
				(await r.store.durableRun(t.id))?.status === "finished"
			) {
				assert.equal(inserted, false);
			}
			t.outboxDone = true;
			break;
		}
		case "claimPull": {
			const connId = r.conns[op[1]];
			if (!connId) break;
			const pulled = await r.coord.pullMachineJobs(r.machineId, "Fifo-Box", {
				connectionId: connId,
				freeSlots: op[2],
				waitMs: 0,
			});
			if (op[1] !== m.conn && pulled) assert.equal(pulled.jobs.length, 0);
			if (op[1] === m.conn) m.lastSeenMs = m.clockMs;
			break;
		}
		case "renewLease": {
			const p = await pick(op[1]);
			if (p?.b.status !== "leased") break;
			const epoch = pickEpoch(p.b.leaseEpoch, op[2]);
			const res = await r.store.renewDurableRunLease({
				runId: p.t.id,
				epoch,
				leaseExpiresAt: iso(m.clockMs + leaseTtlMs),
				...(op[3] ? { ifLeaseExpiredAt: at } : {}),
				updatedAt: at,
			});
			const badGuard =
				op[3] && (!p.b.leaseExpiresAt || p.b.leaseExpiresAt > at);
			if (epoch !== p.b.leaseEpoch || badGuard) assert.equal(res, undefined);
			else assert.ok(res);
			break;
		}
		case "cancelRun": {
			const t = m.runs[op[1] % m.runs.length];
			if (!t) break;
			if ((await r.store.durableRun(t.id))?.status !== "finished") {
				t.cancelledBeforeFinish = true;
			}
			await r.coord.cancelRun(r.deliveryId, t.id);
			break;
		}
		case "recordStep":
		case "settleRun": {
			const p = await pick(op[1]);
			if (!p || p.b.leaseEpoch === 0) break;
			const epoch = Math.max(1, pickEpoch(p.b.leaseEpoch, op[2]));
			const ok =
				op[0] === "recordStep"
					? await r.coord.recordMachineSteps(
							r.machineId,
							p.t.id,
							{
								batch: Math.max(0, p.b.nextBatch + op[3]),
								steps: [{ kind: "note", text: "step" }],
								epoch,
							},
							machineVer,
						)
					: await r.coord.finishMachineRun(
							r.machineId,
							p.t.id,
							op[3] === "replied"
								? { kind: "replied", reply: "ok", epoch }
								: {
										kind: "failed",
										failure: { reason: "agent", detail: "err" },
										epoch,
									},
							machineVer,
						);
			if (isFenced(p.b, epoch)) assert.equal(ok, false);
			break;
		}
		case "disconnect": {
			const connId = r.conns[op[1]];
			if (!connId) break;
			const disc = await r.store.disconnectMachineSession({
				id: r.machineId,
				connectionId: connId,
				at,
				graceMs,
				anchorAtDisconnect: true,
			});
			if (op[1] !== m.conn) {
				assert.equal(disc, undefined);
				break;
			}
			assert.ok(disc);
			m.conn = null;
			for (const run of await r.store.durableRunsOfMachine(r.machineId)) {
				if (run.status === "leased" && run.leaseHolder === connId) {
					await r.store.renewDurableRunLease({
						runId: run.id,
						epoch: run.leaseEpoch,
						leaseExpiresAt: null,
						status: "waiting",
						graceSince: run.graceSince ?? at,
						graceDeadline: run.graceDeadline ?? disc.graceUntil,
						expectedLeaseHolder: connId,
						updatedAt: at,
					});
				}
			}
			break;
		}
		case "heartbeat": {
			const connId = r.conns[op[1]];
			if (!connId) break;
			const open = await r.store.durableRunsOfMachine(r.machineId);
			const res = await r.coord.heartbeatMachine(r.machineId, {
				connectionId: connId,
				register: op[2],
				contractVersion: pullContract,
				programs: readyReport(),
				runs: open
					.filter((x, i) => (op[3] & (1 << i)) !== 0 && x.leaseEpoch > 0)
					.map((x) => ({
						runId: x.id,
						epoch: x.leaseEpoch,
						phase: "alive" as const,
					})),
			});
			if (res && !res.replaced && !res.sessionExpired) {
				m.conn = op[1];
				m.lastSeenMs = m.clockMs;
			}
			break;
		}
		case "advanceClock":
			m.clockMs += op[1];
			r.setClock(m.clockMs);
			break;
		case "expireLeases":
			await r.coord.reconcileOnce();
			if ((await r.store.machineState(r.machineId))?.connectionId === null)
				m.conn = null;
			break;
		default: {
			const exhaustive: never = op[0];
			throw new Error(`Unhandled op: ${String(exhaustive)}`);
		}
	}
};

const toCmd = (op: Op): fc.AsyncCommand<Model, Real> => ({
	check: (m) =>
		op[0] === "enqueue"
			? m.conn !== null &&
				m.clockMs - m.lastSeenMs < 4_500 &&
				m.runs.filter((x) => x.agent === op[1]).length < (op[1] === "A" ? 4 : 2)
			: op[0] === "drainRandom"
				? m.runs.some((x) => !x.outboxDone)
				: op[0] === "disconnect" || op[0] === "heartbeat"
					? true
					: m.runs.length > 0,
	run: async (m, r) => {
		await execOp(op, m, r);
		await assertAllInvariants(m, r);
	},
	toString: () => `${op[0]}(${op.slice(1).join(",")})`,
});

const slotArb = fc.integer({ min: 0, max: 5 });
const connArb = fc.integer({ min: 0, max: 1 });
const agentArb = fc.constantFrom<"A" | "B">("A", "B");
const boolArb = fc.boolean();
const k = <T extends Op[0]>(tag: T) => fc.constant(tag);
const deltaArb = fc.constantFrom<-1 | 0 | 1>(-1, 0, 1);
const endArb = fc.constantFrom<"replied" | "failed">("replied", "failed");
const maskArb = fc.integer({ min: 0, max: 63 });
const clkArb = fc.constantFrom(2_500, 5_500, 11_000);
const enqCmd = fc.tuple(k("enqueue"), agentArb).map(toCmd);
const opCommands = fc.commands<Model, Real, false>(
	[
		enqCmd,
		enqCmd,
		fc
			.tuple(k("drainRandom"), fc.integer({ min: 0, max: 11 }), boolArb)
			.map(toCmd),
		fc
			.tuple(k("claimPull"), connArb, fc.integer({ min: 1, max: 4 }))
			.map(toCmd),
		fc.tuple(k("renewLease"), slotArb, epochArb, boolArb).map(toCmd),
		fc.tuple(k("cancelRun"), slotArb).map(toCmd),
		fc.tuple(k("recordStep"), slotArb, epochArb, deltaArb).map(toCmd),
		fc.tuple(k("settleRun"), slotArb, epochArb, endArb).map(toCmd),
		fc.tuple(k("disconnect"), connArb).map(toCmd),
		fc.tuple(k("heartbeat"), connArb, boolArb, maskArb).map(toCmd),
		fc.tuple(k("advanceClock"), clkArb).map(toCmd),
		fc.constant(["expireLeases"] as Op).map(toCmd),
	],
	{ maxCommands: 32 },
);

test("PBT: multi-run per-agent FIFO, cancel finality, stale epoch fencing & reconnect (coordinator + store)", async (t: TestContext) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	t.after(() => t.mock.timers.reset());
	await fc.assert(
		fc.asyncProperty(opCommands, async (commands) => {
			const dir = mkdtempSync(join(tmpdir(), "pupa-pbt-fifo-"));
			let clock = baseMs;
			const store = await openPostgresStore(await createTestDatabase());
			const eventStream = createLocalEventStream({ store });
			const objectStore = createDirectoryObjectStore({
				dataDir: dir,
				sweepIntervalMs: 0,
			});
			const rooms = await openRooms({
				dataDir: dir,
				store,
				log,
				eventStream,
				holderId: "pbt_gw",
				graceMs,
				idleEvictMs: 0,
				evictSweepMs: 0,
				reconcileStartup: false,
				now: () => clock,
			});
			const coord = createDurableRunCoordinator({
				store,
				rooms,
				eventStream,
				objectStore,
				runners: { "claude-code": async () => ({ reply: "unused" }) },
				log,
				role: "control",
				graceMs,
				heartbeatMs: 25_000,
				now: () => clock,
			});
			const model: Model = {
				runs: [],
				conn: 0,
				lastSeenMs: clock,
				clockMs: clock,
				serial: 1,
			};
			const setClock = (ms: number) => {
				clock = ms;
			};
			try {
				await coord.ready();
				const conns = [ids.conn(1), ids.conn(2)] as const;
				const { user, machineId } = await seedMachine(
					store,
					iso(clock),
					conns[0],
				);
				const created = await rooms.create(
					user,
					{ title: "FIFO", brief: "" },
					{ id: defaultOrgId },
				);
				assert.equal(created.ok, true);
				if (!created.ok) return;
				const deliveryId = created.delivery.id;
				let ownerId: MemberId | undefined;
				await rooms.withRoom(deliveryId, async (room) => {
					ownerId = room.state().members.find((x) => x.kind === "human")?.id;
					await room.append([
						agentJoined("A", machineId),
						agentJoined("B", machineId),
					]);
				});
				assert.ok(ownerId);
				const real: Real = {
					store,
					rooms,
					coord,
					deliveryId,
					machineId,
					ownerId,
					conns,
					setClock,
				};
				await fc.asyncModelRun(() => ({ model, real }), commands);
			} finally {
				for (let i = 0; i < 4; i += 1)
					await new Promise<void>((res) => setImmediate(res));
				await coord.shutdown();
				await rooms.close();
				await eventStream.close();
				await objectStore.close();
				await store.close();
				rmSync(dir, { recursive: true, force: true });
			}
		}),
		pbtOptions("runs.outbox-fifo.coordinator", { runs: 25 }),
	);
});

test("PBT: SQL outbox barrier preserves per-agent queued_seq FIFO under arbitrary materialization permutations, tombstones & stale-epoch fencing", async () => {
	const planArb = fc
		.tuple(
			fc.constantFrom<"machine" | "server">("machine", "server"),
			fc.integer({ min: 2, max: 4 }),
			fc.integer({ min: 1, max: 2 }),
			boolArb,
		)
		.chain(([hk, nA, nB, cancelA]) => {
			const n = nA + nB;
			const all = Array.from({ length: n }, (_, i) => i);
			return fc.tuple(
				fc.constant(hk),
				fc.constant(nA),
				fc.constant(nB),
				fc.constant(cancelA),
				fc.shuffledSubarray(all, { minLength: n, maxLength: n }),
			);
		});
	await fc.assert(
		fc.asyncProperty(planArb, async ([hostKind, nA, nB, cancelA, order]) => {
			const dir = mkdtempSync(join(tmpdir(), "pupa-pbt-perm-fifo-"));
			const store = await openPostgresStore(await createTestDatabase());
			try {
				const at = iso(baseMs);
				const exp = iso(baseMs + 60_000);
				const deliveryId = ids.delivery(1);
				const ownerId = ids.member(1);
				const connId = ids.conn(1);
				const machineId =
					hostKind === "machine"
						? (await seedMachine(store, at, connId)).machineId
						: null;
				await store.insertDelivery({
					id: deliveryId,
					title: "Perm",
					brief: "",
					ownerId,
					createdAt: at,
					orgId: defaultOrgId,
				});
				const lease = await store.acquireRoomLease(deliveryId, "gw", at, exp);
				assert.ok(lease);
				const specs = Array.from({ length: nA + nB }, (_, i) => {
					const agent: "A" | "B" = i < nA ? "A" : "B";
					const seq = i * 2 + 2;
					const ins: DurableRunInsert = {
						id: ids.run(i + 1),
						deliveryId,
						agentId: agentOf(agent),
						triggerMessageId: ids.message(i + 1),
						queuedSeq: seq,
						hostKind,
						machineId,
						machineName: machineId ? "Fifo-Box" : null,
						runner: "claude-code",
						createdAt: at,
					};
					return { agent, seq, ins };
				});
				await store.appendRoomEvents({
					deliveryId,
					holderId: "gw",
					epoch: lease.epoch,
					events: specs.flatMap((s) =>
						queuedEvents(
							s.ins.id,
							s.ins.agentId,
							s.ins.triggerMessageId,
							ownerId,
							`m${s.seq}`,
						).map((body, j) => ({
							deliveryId,
							seq: s.seq - 1 + j,
							at,
							...body,
						})),
					),
					outboxItems: specs.map((s) => ({
						id: `obx_${s.ins.id}`,
						topic: "run.queued" as const,
						deliveryId,
						runId: s.ins.id,
						agentId: s.ins.agentId,
						eventSeq: s.seq,
						payload: {
							run: {
								id: s.ins.id,
								agentId: s.ins.agentId,
								triggerMessageId: s.ins.triggerMessageId,
							},
							queuedSeq: s.seq,
							hostKind,
							machineId,
							machineName: s.ins.machineName,
							runner: "claude-code",
						},
						createdAt: at,
					})),
				});
				const firstA = specs[0];
				assert.ok(firstA);
				if (cancelA) await store.tombstoneDurableRunCancel(firstA.ins, at);
				const claimed: Record<"A" | "B", number[]> = { A: [], B: [] };
				const done = new Set<RunId>(cancelA ? [firstA.ins.id] : []);
				const claimOne = () =>
					machineId === null
						? store.claimServerRun("w1", at, exp)
						: store
								.claimMachineRuns({
									machineId,
									connectionId: connId,
									readyRunners: ["claude-code"],
									limit: 1,
									nowIso: at,
									leaseExpiresAtIso: exp,
								})
								.then((list) => list[0]);
				for (const idx of order) {
					const spec = specs[idx];
					if (!spec) continue;
					const insOk = await store.insertDurableRun(spec.ins);
					await store.completeOutbox(`obx_${spec.ins.id}`, at);
					if (cancelA && spec === firstA) assert.equal(insOk, false);
					for (let c = await claimOne(); c; c = await claimOne()) {
						const m = specs.find((x) => x.ins.id === c.id);
						assert.ok(m);
						for (const e of specs)
							if (e.agent === m.agent && e.seq < m.seq)
								assert.ok(done.has(e.ins.id));
						const staleEpoch = c.leaseEpoch + 1;
						const settle = (epoch: number) =>
							store.settleDurableRun({
								runId: c.id,
								epoch,
								requireUncancelled: true,
								updatedAt: at,
							});
						assert.equal(await settle(staleEpoch), "fenced");
						const stepRes = await store.recordDurableRunSteps({
							runId: c.id,
							epoch: staleEpoch,
							batch: 0,
							count: 1,
							maxSteps: 10,
							updatedAt: at,
						});
						assert.equal(stepRes.kind, "fenced");
						claimed[m.agent].push(m.seq);
						assert.notEqual(await settle(c.leaseEpoch), "fenced");
						done.add(c.id);
					}
				}
				assert.deepEqual(
					claimed.A,
					specs
						.filter((s) => s.agent === "A" && !(cancelA && s === firstA))
						.map((s) => s.seq),
				);
				assert.deepEqual(
					claimed.B,
					specs.filter((s) => s.agent === "B").map((s) => s.seq),
				);
			} finally {
				await store.close();
				rmSync(dir, { recursive: true, force: true });
			}
		}),
		pbtOptions("runs.outbox-fifo.sql-permutation", { runs: 25 }),
	);
});
