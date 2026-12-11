import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Handle } from "../../../../packages/contract/src/events.ts";
import {
	type DeliveryId,
	type MachineId,
	type MemberId,
	type MessageId,
	newId,
	type RunId,
} from "../../../../packages/contract/src/ids.ts";
import type {
	MachineEvent,
	MachineJob,
} from "../../../../packages/contract/src/machine-api.ts";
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
import { openSqliteStore } from "../../store-sqlite.ts";
import { createDirectoryObjectStore } from "../images/object-store.ts";
import { openRooms, type Rooms } from "../rooms/rooms.ts";
import {
	createDurableRunCoordinator,
	type DurableRunCoordinator,
} from "./durable-runs.ts";
import type { MachineConnection } from "./machines.ts";

const silentLog = createLogger(() => {});
const pullContract = String(contractVersion.machine);
const legacyContract = version("1.9.0");

const flushAsync = async (turns = 16) => {
	for (let i = 0; i < turns; i += 1) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
};

type PauseGate = {
	readonly reached: Promise<void>;
	readonly hook: () => Promise<void>;
	release(): void;
};

const createGate = (mode: "once" | "persistent" = "once"): PauseGate => {
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	let fired = false;
	return {
		reached: entered.promise,
		hook: async () => {
			if (mode === "once" && fired) return;
			fired = true;
			entered.resolve();
			await released.promise;
		},
		release: () => {
			released.resolve();
		},
	};
};

type GateHooks = {
	beforeStore?: Partial<Record<keyof Store, () => Promise<void>>>;
	afterStore?: Partial<Record<keyof Store, () => Promise<void>>>;
	beforeWithRoom?: () => Promise<void>;
	afterWithRoom?: () => Promise<void>;
};

const gateScope = new AsyncLocalStorage<GateHooks>();

const wrapStore = (rawStore: Store): Store =>
	new Proxy(rawStore, {
		get(target, prop, receiver) {
			const value = Reflect.get(target, prop, receiver);
			if (typeof value !== "function" || typeof prop !== "string") {
				return value;
			}
			const key = prop as keyof Store;
			return (...args: unknown[]) => {
				const hooks = gateScope.getStore();
				const before = hooks?.beforeStore?.[key];
				const after = hooks?.afterStore?.[key];
				if (before === undefined && after === undefined) {
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				}
				return (async () => {
					if (before !== undefined) await before();
					const result = await (value as (...a: unknown[]) => unknown).apply(
						target,
						args,
					);
					if (after !== undefined) await after();
					return result;
				})();
			};
		},
	});

const wrapRooms = (rawRooms: Rooms): Rooms =>
	new Proxy(rawRooms, {
		get(target, prop, receiver) {
			if (prop === "withRoom") {
				return (...args: unknown[]) => {
					const hooks = gateScope.getStore();
					const before = hooks?.beforeWithRoom;
					const after = hooks?.afterWithRoom;
					if (before === undefined && after === undefined) {
						return (target.withRoom as (...a: unknown[]) => unknown)(...args);
					}
					return (async () => {
						if (before !== undefined) await before();
						const result = await (
							target.withRoom as (...a: unknown[]) => Promise<unknown>
						)(...args);
						if (after !== undefined) await after();
						return result;
					})();
				};
			}
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});

type LegacyStreamSpy = {
	connection: MachineConnection;
	events: MachineEvent[];
	nextJob: Promise<MachineJob>;
};

const createLegacyStreamSpy = (): LegacyStreamSpy => {
	const events: MachineEvent[] = [];
	const jobDeferred = Promise.withResolvers<MachineJob>();
	let gotJob = false;
	return {
		events,
		nextJob: jobDeferred.promise,
		connection: {
			send: (event) => {
				events.push(event);
				if (event.kind === "job" && !gotJob) {
					gotJob = true;
					jobDeferred.resolve(event.job);
				}
			},
			close: () => {},
			abort: () => {},
		},
	};
};

type Harness = {
	rawStore: Store;
	coordinator: DurableRunCoordinator;
	user: User;
	machineId: MachineId;
	machineName: string;
	deliveryId: DeliveryId;
	agentId: MemberId;
	msgId: MessageId;
	runId: RunId;
	graceMs: number;
	nowMs: () => number;
	advanceClock: (ms: number) => void;
	queueRun: () => Promise<void>;
	adoptStartedRun: () => Promise<void>;
	trackGate: (gate: PauseGate) => PauseGate;
	trackAbort: (abort: AbortController) => AbortController;
	trackBg: <T>(promise: Promise<T>) => Promise<T>;
};

const frozenContexts = new WeakSet<TestContext>();

const createHarness = async (t: TestContext): Promise<Harness> => {
	if (!frozenContexts.has(t)) {
		frozenContexts.add(t);
		t.mock.timers.enable({ apis: ["setInterval"] });
		t.after(() => {
			t.mock.timers.reset();
		});
	}

	const dir = mkdtempSync(join(tmpdir(), "pupa-formal-fixes-"));

	const graceMs = 10_000;
	let clock = Date.parse("2026-12-03T00:00:00.000Z");

	const rawStore = await openSqliteStore(join(dir, "pupa.sqlite"));
	const store = wrapStore(rawStore);
	const eventStream = createLocalEventStream({ store: rawStore });
	const objectStore = createDirectoryObjectStore({
		dataDir: dir,
		sweepIntervalMs: 0,
	});

	const openRuntime = async (reconcileStartup: boolean) => {
		const rawRooms = await openRooms({
			dataDir: dir,
			store: rawStore,
			log: silentLog,
			eventStream,
			holderId: "formal_fix_test_gateway",
			graceMs,
			idleEvictMs: 0,
			evictSweepMs: 0,
			reconcileStartup,
			now: () => clock,
		});
		const rooms = wrapRooms(rawRooms);
		const coordinator = createDurableRunCoordinator({
			store,
			rooms,
			eventStream,
			objectStore,
			runners: { "claude-code": async () => ({ reply: "unused" }) },
			log: silentLog,
			role: "control",
			graceMs,
			heartbeatMs: 25_000,
			now: () => clock,
		});
		await coordinator.ready();
		return { rawRooms, coordinator };
	};

	const user: User = {
		id: newId.user(),
		email: Email.parse("formal@example.com"),
		displayName: "Formal Tester",
		isAdmin: true,
	};
	await rawStore.insertUser(
		{ user, passwordHash: "unused" },
		new Date(clock).toISOString(),
	);

	const machineId = newId.machine();
	const machineName = "Formal-Box";
	await rawStore.insertMachine(
		{
			id: machineId,
			ownerId: user.id,
			name: machineName,
			createdAt: new Date(clock).toISOString(),
		},
		`hash_${machineId}`,
	);

	let runtime = await openRuntime(false);

	const created = await runtime.rawRooms.create(
		user,
		{
			title: "Formal verification regression",
			brief: "",
		},
		{ id: defaultOrgId },
	);
	if (!created.ok) {
		throw new Error("Failed to create test delivery");
	}
	const deliveryId = created.delivery.id;
	const agentId = newId.member();
	const msgId = newId.message();
	const runId = newId.run();

	await runtime.rawRooms.withRoom(deliveryId, async (room) => {
		await room.append([
			{
				kind: "member.joined",
				member: {
					id: agentId,
					kind: "agent",
					handle: Handle.parse("claude"),
					displayName: "Claude",
					agent: {
						runner: "claude-code",
						model: "claude-sonnet-5-5",
						permissions: defaultClaudePermissions,
						host: { kind: "machine", machineId, machineName },
					},
				},
			},
		]);
	});

	const gates: PauseGate[] = [];
	const aborts: AbortController[] = [];
	const background: Promise<unknown>[] = [];

	const harness: Harness = {
		rawStore,
		get coordinator() {
			return runtime.coordinator;
		},
		user,
		machineId,
		machineName,
		deliveryId,
		agentId,
		msgId,
		runId,
		graceMs,
		nowMs: () => clock,
		advanceClock: (ms) => {
			clock += ms;
		},
		queueRun: async () => {
			await runtime.rawRooms.withRoom(deliveryId, async (room) => {
				const owner = room.state().members.find((m) => m.kind === "human");
				if (owner === undefined) throw new Error("Missing room owner");
				await room.append([
					{
						kind: "message.posted",
						message: {
							id: msgId,
							authorId: owner.id,
							body: "@claude run task",
							mentions: [agentId],
						},
					},
					{
						kind: "run.queued",
						run: { id: runId, agentId, triggerMessageId: msgId },
					},
				]);
			});
			await runtime.coordinator.drainOutboxOnce();
		},
		adoptStartedRun: async () => {
			const startedIso = new Date(clock).toISOString();
			await rawStore.touchMachine(machineId, startedIso);
			await runtime.rawRooms.withRoom(deliveryId, async (room) => {
				const owner = room.state().members.find((m) => m.kind === "human");
				if (owner === undefined) throw new Error("Missing room owner");
				await room.append([
					{
						kind: "message.posted",
						message: {
							id: msgId,
							authorId: owner.id,
							body: "@claude adopted task",
							mentions: [agentId],
						},
					},
					{
						kind: "run.queued",
						run: { id: runId, agentId, triggerMessageId: msgId },
					},
					{ kind: "run.started", runId },
				]);
			});
			await runtime.coordinator.shutdown();
			await runtime.rawRooms.close();
			runtime = await openRuntime(true);
		},
		trackGate: (gate) => {
			gates.push(gate);
			return gate;
		},
		trackAbort: (abort) => {
			aborts.push(abort);
			return abort;
		},
		trackBg: <T>(promise: Promise<T>): Promise<T> => {
			background.push(promise.catch(() => undefined));
			return promise;
		},
	};

	t.after(async () => {
		for (const abort of aborts) abort.abort();
		for (const gate of gates) gate.release();
		await Promise.allSettled(background);
		await flushAsync();
		await runtime.coordinator.shutdown();
		await runtime.rawRooms.close();
		await eventStream.close();
		await objectStore.close();
		await rawStore.close();
		rmSync(dir, { recursive: true, force: true });
	});

	return harness;
};

test("Bug 1A (ValidLeaseOwnership): non-register heartbeat after markMachineStopped returns replaced and does not resurrect stopped machine", async (t) => {
	const h = await createHarness(t);
	const conn1 = newId.machineConnection();

	const registered = await h.coordinator.heartbeatMachine(h.machineId, {
		connectionId: conn1,
		register: true,
		contractVersion: pullContract,
		programs: readyReport(),
		runs: [],
	});
	assert.equal(registered?.replaced, false);

	await h.coordinator.markMachineStopped(h.machineId);
	const afterStop = await h.rawStore.machineState(h.machineId);
	assert.equal(afterStop?.connectionId, null);
	assert.equal(afterStop?.intentionalStop, true);

	const staleBeat = await h.coordinator.heartbeatMachine(h.machineId, {
		connectionId: conn1,
		register: false,
		runs: [],
	});
	const afterBeat = await h.rawStore.machineState(h.machineId);

	assert.equal(
		staleBeat?.replaced,
		true,
		"in-flight non-register heartbeat must be rejected as replaced after markMachineStopped",
	);
	assert.equal(
		afterBeat?.connectionId,
		null,
		"stopped machine must keep connectionId === null",
	);
	assert.equal(
		afterBeat?.intentionalStop,
		true,
		"stopped machine must keep intentionalStop === true",
	);
});

test("Bug 1B (ValidLeaseOwnership): stale disconnect paused before renewDurableRunLease does not overwrite newer connection's leased run or append spurious run.waiting", async (t) => {
	const h = await createHarness(t);
	const conn1 = newId.machineConnection();
	const conn2 = newId.machineConnection();

	await h.coordinator.heartbeatMachine(h.machineId, {
		connectionId: conn1,
		register: true,
		contractVersion: pullContract,
		programs: readyReport(),
		runs: [],
	});
	await h.queueRun();

	const pulled = await h.coordinator.pullMachineJobs(
		h.machineId,
		h.machineName,
		{ connectionId: conn1, freeSlots: 1, waitMs: 0 },
	);
	assert.equal(pulled?.jobs.length, 1);
	const epoch1 = pulled?.jobs[0]?.epoch;
	assert.equal(epoch1, 1);

	const pullEnteredWait = Promise.withResolvers<void>();
	let notedFirstRead = false;
	const pauseBeforeDisconnectRenew = h.trackGate(createGate());
	const abort1 = h.trackAbort(new AbortController());

	const disconnectPull = h.trackBg(
		gateScope.run(
			{
				afterStore: {
					durableRunsOfMachine: async () => {
						if (!notedFirstRead) {
							notedFirstRead = true;
							pullEnteredWait.resolve();
						}
					},
				},
				beforeStore: {
					renewDurableRunLease: pauseBeforeDisconnectRenew.hook,
				},
			},
			() =>
				h.coordinator.pullMachineJobs(
					h.machineId,
					h.machineName,
					{ connectionId: conn1, freeSlots: 0, waitMs: 60_000 },
					{ signal: abort1.signal },
				),
		),
	);

	await pullEnteredWait.promise;
	await flushAsync();
	abort1.abort();
	await pauseBeforeDisconnectRenew.reached;

	const disconnectedMachine = await h.rawStore.machineState(h.machineId);
	assert.equal(disconnectedMachine?.connectionId, null);

	const reattached = await h.coordinator.heartbeatMachine(h.machineId, {
		connectionId: conn2,
		register: true,
		contractVersion: pullContract,
		programs: readyReport(),
		runs: [{ runId: h.runId, epoch: epoch1, phase: "alive" }],
	});
	assert.equal(reattached?.replaced, false);

	const beforeResume = await h.rawStore.durableRun(h.runId);
	assert.equal(beforeResume?.status, "leased");
	assert.equal(beforeResume?.leaseHolder, conn2);

	const waitingCountBefore = (
		await h.rawStore.eventsAfter(h.deliveryId, 0)
	).filter((e) => e.kind === "run.waiting" && e.runId === h.runId).length;

	pauseBeforeDisconnectRenew.release();
	await disconnectPull;

	const afterResume = await h.rawStore.durableRun(h.runId);
	const waitingCountAfter = (
		await h.rawStore.eventsAfter(h.deliveryId, 0)
	).filter((e) => e.kind === "run.waiting" && e.runId === h.runId).length;

	assert.equal(
		afterResume?.status,
		"leased",
		"stale disconnect must not overwrite conn2's active leased run to waiting",
	);
	assert.equal(afterResume?.leaseHolder, conn2);
	assert.notEqual(afterResume?.leaseExpiresAt, null);
	assert.equal(
		waitingCountAfter,
		waitingCountBefore,
		"stale disconnect must not append a spurious run.waiting event after conn2 reattached",
	);
});

test("Bug 2 (NoDuplicateOrUnauthorizedDispatch): replaced conn1 cannot hijack connection_id=NULL after conn2 disconnects or pull a duplicate copy", async (t) => {
	const h = await createHarness(t);
	await h.adoptStartedRun();

	const adopted = await h.rawStore.durableRun(h.runId);
	assert.equal(adopted?.status, "waiting");
	assert.equal(adopted?.leaseHolder, "adopted");
	assert.equal(adopted?.leaseEpoch, 0);

	const conn1 = newId.machineConnection();
	const conn2 = newId.machineConnection();

	const reg1 = await h.coordinator.heartbeatMachine(h.machineId, {
		connectionId: conn1,
		register: true,
		contractVersion: pullContract,
		programs: readyReport(),
		runs: [{ runId: h.runId, epoch: 0, phase: "alive" }],
	});
	assert.equal(reg1?.replaced, false);
	assert.deepEqual(reg1?.keepRunIds, [h.runId]);

	const reg2 = await h.coordinator.heartbeatMachine(h.machineId, {
		connectionId: conn2,
		register: true,
		contractVersion: pullContract,
		programs: readyReport(),
		runs: [],
	});
	assert.equal(reg2?.replaced, false);

	const afterReg2 = await h.rawStore.durableRun(h.runId);
	assert.equal(afterReg2?.status, "waiting");
	assert.equal(afterReg2?.reranPending, true);

	const conn2PullReady = Promise.withResolvers<void>();
	let conn2Read = false;
	const abort2 = h.trackAbort(new AbortController());
	const conn2Pull = h.trackBg(
		gateScope.run(
			{
				afterStore: {
					durableRunsOfMachine: async () => {
						if (!conn2Read) {
							conn2Read = true;
							conn2PullReady.resolve();
						}
					},
				},
			},
			() =>
				h.coordinator.pullMachineJobs(
					h.machineId,
					h.machineName,
					{ connectionId: conn2, freeSlots: 0, waitMs: 60_000 },
					{ signal: abort2.signal },
				),
		),
	);
	await conn2PullReady.promise;
	await flushAsync();
	abort2.abort();
	await conn2Pull;

	const afterConn2Disc = await h.rawStore.machineState(h.machineId);
	assert.equal(afterConn2Disc?.connectionId, null);

	const hijackBeat = await h.coordinator.heartbeatMachine(h.machineId, {
		connectionId: conn1,
		register: false,
		programs: readyReport(),
		runs: [],
	});
	const machineAfterHijack = await h.rawStore.machineState(h.machineId);
	const duplicatePull = await h.coordinator.pullMachineJobs(
		h.machineId,
		h.machineName,
		{ connectionId: conn1, freeSlots: 1, waitMs: 0 },
	);
	const runAfterPull = await h.rawStore.durableRun(h.runId);

	assert.equal(
		hijackBeat?.sessionExpired,
		true,
		"replaced conn1 non-register heartbeat must be rejected as sessionExpired when connection_id is NULL",
	);
	assert.equal(
		machineAfterHijack?.connectionId,
		null,
		"replaced conn1 heartbeat must leave connectionId === null",
	);
	assert.equal(
		duplicatePull?.jobs.length,
		0,
		"replaced conn1 must not pull a duplicate rerun copy",
	);
	assert.equal(runAfterPull?.status, "waiting");
	assert.equal(runAfterPull?.reranPending, true);
});

test("Bug 3 (FencedZombieWrite): legacy SSE pre-rerun result paused before settleDurableRun cannot settle newer rerun or reranPending run", async (t) => {
	await t.test(
		"fences legacy pre-rerun result after conn2 pumps rerun at epoch=1",
		async (st) => {
			const h = await createHarness(st);
			await h.adoptStartedRun();

			const conn1 = newId.machineConnection();
			const conn2 = newId.machineConnection();
			const spy1 = createLegacyStreamSpy();
			const spy2 = createLegacyStreamSpy();

			const disconnect1 = await h.coordinator.connectLegacyStream(
				h.machineId,
				h.machineName,
				conn1,
				spy1.connection,
				legacyContract,
			);
			const claimed = await h.coordinator.claimLegacyHeld(h.machineId, conn1, [
				{ runId: h.runId, phase: "alive" },
			]);
			assert.deepEqual(claimed, [h.runId]);
			await disconnect1();

			const pauseBeforeSettle = h.trackGate(createGate());
			const staleFinish = h.trackBg(
				gateScope.run({ beforeWithRoom: pauseBeforeSettle.hook }, () =>
					h.coordinator.finishMachineRun(
						h.machineId,
						h.runId,
						{ kind: "replied", reply: "stale pre-rerun reply from conn1" },
						legacyContract,
					),
				),
			);
			await pauseBeforeSettle.reached;

			await h.coordinator.connectLegacyStream(
				h.machineId,
				h.machineName,
				conn2,
				spy2.connection,
				legacyContract,
			);
			const reported = await h.coordinator.reportLegacyPrograms(
				h.machineId,
				conn2,
				readyReport(),
			);
			assert.equal(reported, true);
			const rerunJob = await spy2.nextJob;
			assert.equal(rerunJob.runId, h.runId);
			assert.equal(rerunJob.epoch, 1);

			const beforeResume = await h.rawStore.durableRun(h.runId);
			assert.equal(beforeResume?.status, "leased");
			assert.equal(beforeResume?.leaseHolder, conn2);
			assert.equal(beforeResume?.leaseEpoch, 1);

			pauseBeforeSettle.release();
			const staleAccepted = await staleFinish;
			const afterResume = await h.rawStore.durableRun(h.runId);
			const finishedEvents = (
				await h.rawStore.eventsAfter(h.deliveryId, 0)
			).filter((e) => e.kind === "run.finished" && e.runId === h.runId);

			assert.equal(
				staleAccepted,
				false,
				"legacy pre-rerun result must be fenced after conn2 pumped rerun at epoch=1",
			);
			assert.equal(afterResume?.status, "leased");
			assert.equal(afterResume?.leaseHolder, conn2);
			assert.equal(afterResume?.leaseEpoch, 1);
			assert.equal(finishedEvents.length, 0);
		},
	);

	await t.test(
		"fences legacy pre-rerun result while reranPending=true at epoch=0",
		async (st) => {
			const h = await createHarness(st);
			await h.adoptStartedRun();

			const conn1 = newId.machineConnection();
			const conn2 = newId.machineConnection();
			const spy1 = createLegacyStreamSpy();
			const spy2 = createLegacyStreamSpy();

			const disconnect1 = await h.coordinator.connectLegacyStream(
				h.machineId,
				h.machineName,
				conn1,
				spy1.connection,
				legacyContract,
			);
			await h.coordinator.claimLegacyHeld(h.machineId, conn1, [
				{ runId: h.runId, phase: "alive" },
			]);
			await disconnect1();

			const pauseBeforeSettle = h.trackGate(createGate());
			const staleFinish = h.trackBg(
				gateScope.run({ beforeWithRoom: pauseBeforeSettle.hook }, () =>
					h.coordinator.finishMachineRun(
						h.machineId,
						h.runId,
						{
							kind: "replied",
							reply: "stale pre-rerun reply during reranPending",
						},
						legacyContract,
					),
				),
			);
			await pauseBeforeSettle.reached;

			await h.coordinator.connectLegacyStream(
				h.machineId,
				h.machineName,
				conn2,
				spy2.connection,
				legacyContract,
			);
			const blockPumpClaim = h.trackGate(createGate("persistent"));
			const reported = await gateScope.run(
				{ beforeStore: { claimMachineRuns: blockPumpClaim.hook } },
				() =>
					h.coordinator.reportLegacyPrograms(h.machineId, conn2, readyReport()),
			);
			assert.equal(reported, true);
			await blockPumpClaim.reached;

			const beforeResume = await h.rawStore.durableRun(h.runId);
			assert.equal(beforeResume?.status, "waiting");
			assert.equal(beforeResume?.leaseEpoch, 0);
			assert.equal(beforeResume?.reranPending, true);

			pauseBeforeSettle.release();
			const staleAccepted = await staleFinish;
			const afterResume = await h.rawStore.durableRun(h.runId);

			assert.equal(
				staleAccepted,
				false,
				"legacy pre-rerun result must be fenced while reranPending=true at epoch=0",
			);
			assert.equal(afterResume?.status, "waiting");
			assert.equal(afterResume?.reranPending, true);

			blockPumpClaim.release();
			await flushAsync();
		},
	);
});

test("Bug 4 (NoDroppedLiveResult): legacy SSE result is accepted during adoption and reconnect handshakes before /held completes", async (t) => {
	await t.test(
		"accepts legacy /result for adopted run before claimLegacyHeld completes",
		async (st) => {
			const h = await createHarness(st);
			await h.adoptStartedRun();

			const adopted = await h.rawStore.durableRun(h.runId);
			assert.equal(adopted?.status, "waiting");
			assert.equal(adopted?.leaseHolder, "adopted");
			assert.equal(adopted?.leaseEpoch, 0);

			const conn1 = newId.machineConnection();
			const spy1 = createLegacyStreamSpy();
			await h.coordinator.connectLegacyStream(
				h.machineId,
				h.machineName,
				conn1,
				spy1.connection,
				legacyContract,
			);

			const mState = await h.rawStore.machineState(h.machineId);
			assert.equal(mState?.connectionId, conn1);
			assert.equal(mState?.programs, null);

			const accepted = await h.coordinator.finishMachineRun(
				h.machineId,
				h.runId,
				{ kind: "replied", reply: "finished before legacy /held" },
				legacyContract,
			);
			const finished = (await h.rawStore.eventsAfter(h.deliveryId, 0)).find(
				(e) => e.kind === "run.finished" && e.runId === h.runId,
			);

			assert.equal(
				accepted,
				true,
				"legacy result for adopted run must be accepted before claimLegacyHeld completes",
			);
			assert.equal(
				finished?.kind === "run.finished" ? finished.outcome.kind : undefined,
				"succeeded",
			);
		},
	);

	await t.test(
		"accepts legacy /result during normal conn1 -> conn2 reconnect before /held and /programs",
		async (st) => {
			const h = await createHarness(st);
			const conn1 = newId.machineConnection();
			const conn2 = newId.machineConnection();
			const spy1 = createLegacyStreamSpy();
			const spy2 = createLegacyStreamSpy();

			const disconnect1 = await h.coordinator.connectLegacyStream(
				h.machineId,
				h.machineName,
				conn1,
				spy1.connection,
				legacyContract,
			);
			assert.equal(
				await h.coordinator.reportLegacyPrograms(
					h.machineId,
					conn1,
					readyReport(),
				),
				true,
			);
			await h.queueRun();

			const firstJob = await spy1.nextJob;
			assert.equal(firstJob.runId, h.runId);
			assert.equal(firstJob.epoch, 1);

			await disconnect1();
			const afterDisc = await h.rawStore.durableRun(h.runId);
			assert.equal(afterDisc?.status, "waiting");
			assert.equal(afterDisc?.leaseHolder, conn1);

			await h.coordinator.connectLegacyStream(
				h.machineId,
				h.machineName,
				conn2,
				spy2.connection,
				legacyContract,
			);
			const reconnectingMachine = await h.rawStore.machineState(h.machineId);
			assert.equal(reconnectingMachine?.connectionId, conn2);
			assert.equal(reconnectingMachine?.programs, null);

			const accepted = await h.coordinator.finishMachineRun(
				h.machineId,
				h.runId,
				{ kind: "replied", reply: "finished during legacy conn2 handshake" },
				legacyContract,
			);
			const finished = (await h.rawStore.eventsAfter(h.deliveryId, 0)).find(
				(e) => e.kind === "run.finished" && e.runId === h.runId,
			);

			assert.equal(
				accepted,
				true,
				"legacy result during conn1 -> conn2 reconnect handshake must be accepted before /held and /programs",
			);
			assert.equal(
				finished?.kind === "run.finished" ? finished.outcome.kind : undefined,
				"succeeded",
			);
		},
	);
});

test("Bug 5A (TerminalAndCancelHonored): revokeMachine honors concurrently committed cancelRun as cancelled with zero recovery.failed events", async (t) => {
	const h = await createHarness(t);
	await h.adoptStartedRun();

	const pauseBeforeCancelSettle = h.trackGate(createGate());
	const cancelPromise = h.trackBg(
		gateScope.run({ beforeWithRoom: pauseBeforeCancelSettle.hook }, () =>
			h.coordinator.cancelRun(h.deliveryId, h.runId),
		),
	);
	await pauseBeforeCancelSettle.reached;

	const runBeforeRevoke = await h.rawStore.durableRun(h.runId);
	assert.equal(runBeforeRevoke?.cancelRequested, true);
	assert.equal(runBeforeRevoke?.status, "waiting");

	await h.rawStore.revokeMachine(
		h.machineId,
		h.user.id,
		new Date(h.nowMs()).toISOString(),
	);
	await h.coordinator.revokeMachine(h.machineId);

	pauseBeforeCancelSettle.release();
	await cancelPromise;
	await flushAsync();

	const events = await h.rawStore.eventsAfter(h.deliveryId, 0);
	const finishedEvents = events.filter(
		(e) => e.kind === "run.finished" && e.runId === h.runId,
	);
	const recoveryFailed = events.filter((e) => e.kind === "recovery.failed");

	assert.equal(finishedEvents.length, 1);
	assert.equal(
		finishedEvents[0]?.kind === "run.finished"
			? finishedEvents[0].outcome.kind
			: undefined,
		"cancelled",
		"revokeMachine must settle a cancel_requested run as cancelled, not failed (machine-revoked)",
	);
	assert.equal(
		recoveryFailed.length,
		0,
		"cancelled run must not emit recovery.failed events",
	);
});

test("Bug 5B (TerminalAndCancelHonored): reconcileOnce honors concurrently committed cancelRun as cancelled with zero recovery.failed events", async (t) => {
	const h = await createHarness(t);
	await h.adoptStartedRun();

	h.advanceClock(h.graceMs + 50);

	const pauseBeforeReconcileSettle = h.trackGate(createGate());
	const reconcilePromise = h.trackBg(
		gateScope.run({ beforeWithRoom: pauseBeforeReconcileSettle.hook }, () =>
			h.coordinator.reconcileOnce(),
		),
	);
	await pauseBeforeReconcileSettle.reached;

	const pauseBeforeCancelSettle = h.trackGate(createGate());
	const cancelPromise = h.trackBg(
		gateScope.run({ beforeWithRoom: pauseBeforeCancelSettle.hook }, () =>
			h.coordinator.cancelRun(h.deliveryId, h.runId),
		),
	);
	await pauseBeforeCancelSettle.reached;

	const runAtPause = await h.rawStore.durableRun(h.runId);
	assert.equal(runAtPause?.cancelRequested, true);
	assert.equal(runAtPause?.status, "waiting");

	pauseBeforeReconcileSettle.release();
	await reconcilePromise;

	pauseBeforeCancelSettle.release();
	await cancelPromise;
	await flushAsync();

	const events = await h.rawStore.eventsAfter(h.deliveryId, 0);
	const finishedEvents = events.filter(
		(e) => e.kind === "run.finished" && e.runId === h.runId,
	);
	const recoveryFailed = events.filter((e) => e.kind === "recovery.failed");

	assert.equal(finishedEvents.length, 1);
	assert.equal(
		finishedEvents[0]?.kind === "run.finished"
			? finishedEvents[0].outcome.kind
			: undefined,
		"cancelled",
		"reconcileOnce must settle a cancel_requested run as cancelled, not failed (machine-disconnected)",
	);
	assert.equal(
		recoveryFailed.length,
		0,
		"cancelled run must not emit recovery.failed events",
	);
});

test("Bug 5C (TerminalAndCancelHonored): heartbeatMachine(alive) paused before room.append does not append run.recovering or run.resumed after run.finished", async (t) => {
	const h = await createHarness(t);
	const conn1 = newId.machineConnection();
	const conn2 = newId.machineConnection();

	await h.coordinator.heartbeatMachine(h.machineId, {
		connectionId: conn1,
		register: true,
		contractVersion: pullContract,
		programs: readyReport(),
		runs: [],
	});
	await h.queueRun();

	const pulled = await h.coordinator.pullMachineJobs(
		h.machineId,
		h.machineName,
		{ connectionId: conn1, freeSlots: 1, waitMs: 0 },
	);
	const epoch1 = pulled?.jobs[0]?.epoch;
	assert.equal(epoch1, 1);

	h.advanceClock(h.coordinator.machineLeaseTtlMs + 50);
	await h.coordinator.reconcileOnce();

	const waitingRun = await h.rawStore.durableRun(h.runId);
	assert.equal(waitingRun?.status, "waiting");

	const pauseBeforeResumedAppend = h.trackGate(createGate());
	const hbPromise = h.trackBg(
		gateScope.run({ beforeWithRoom: pauseBeforeResumedAppend.hook }, () =>
			h.coordinator.heartbeatMachine(h.machineId, {
				connectionId: conn2,
				register: true,
				contractVersion: pullContract,
				programs: readyReport(),
				runs: [{ runId: h.runId, epoch: epoch1, phase: "alive" }],
			}),
		),
	);
	await pauseBeforeResumedAppend.reached;

	const leasedBeforeStop = await h.rawStore.durableRun(h.runId);
	assert.equal(leasedBeforeStop?.status, "leased");
	assert.equal(leasedBeforeStop?.leaseHolder, conn2);

	await h.coordinator.markMachineStopped(h.machineId);

	pauseBeforeResumedAppend.release();
	await hbPromise;

	const events = await h.rawStore.eventsAfter(h.deliveryId, 0);
	const finishedIdx = events.findIndex(
		(e) => e.kind === "run.finished" && e.runId === h.runId,
	);
	assert.notEqual(finishedIdx, -1, "run must be finished in the room timeline");

	const postFinishRecoveryEvents = events
		.slice(finishedIdx + 1)
		.filter(
			(e) =>
				"runId" in e &&
				e.runId === h.runId &&
				(e.kind === "run.recovering" || e.kind === "run.resumed"),
		);
	assert.deepEqual(
		postFinishRecoveryEvents,
		[],
		"heartbeatMachine must not append run.recovering or run.resumed after run.finished",
	);
});

test("Bug 6 (NoStrandedRun): pull abort after updateDurableRunStart and before markMachineRunsDispatched returns empty jobs and releases run out of leased", async (t) => {
	const h = await createHarness(t);
	await h.adoptStartedRun();

	const conn1 = newId.machineConnection();
	const registered = await h.coordinator.heartbeatMachine(h.machineId, {
		connectionId: conn1,
		register: true,
		contractVersion: pullContract,
		programs: readyReport(),
		runs: [],
	});
	assert.equal(registered?.replaced, false);

	const pendingRerun = await h.rawStore.durableRun(h.runId);
	assert.equal(pendingRerun?.status, "waiting");
	assert.equal(pendingRerun?.reranPending, true);

	// Hold an active background pull open on conn1 so lease TTL expiry cannot bail out a stranded leased run.
	const bgReady = Promise.withResolvers<void>();
	let bgRead = false;
	const bgAbort = h.trackAbort(new AbortController());
	h.trackBg(
		gateScope.run(
			{
				afterStore: {
					durableRunsOfMachine: async () => {
						if (!bgRead) {
							bgRead = true;
							bgReady.resolve();
						}
					},
				},
			},
			() =>
				h.coordinator.pullMachineJobs(
					h.machineId,
					h.machineName,
					{ connectionId: conn1, freeSlots: 0, waitMs: 60_000 },
					{ signal: bgAbort.signal },
				),
		),
	);
	await bgReady.promise;
	await flushAsync();

	// Second pull claims the rerun (epoch=1), commits updateDurableRunStart, and aborts BEFORE markMachineRunsDispatched.
	const pauseAfterBuildStart = h.trackGate(createGate());
	const pullAbort = h.trackAbort(new AbortController());
	const pullPromise = h.trackBg(
		gateScope.run({ afterWithRoom: pauseAfterBuildStart.hook }, () =>
			h.coordinator.pullMachineJobs(
				h.machineId,
				h.machineName,
				{ connectionId: conn1, freeSlots: 1, waitMs: 0 },
				{ signal: pullAbort.signal },
			),
		),
	);
	await pauseAfterBuildStart.reached;

	const atPause = await h.rawStore.durableRun(h.runId);
	assert.equal(atPause?.status, "leased");
	assert.equal(atPause?.leaseEpoch, 1);
	assert.notEqual(atPause?.startedAt, null);
	assert.equal(atPause?.dispatchedAt, null);

	pullAbort.abort();
	pauseAfterBuildStart.release();
	const pullRes = await pullPromise;

	const afterAbort = await h.rawStore.durableRun(h.runId);
	assert.equal(
		pullRes?.jobs.length,
		0,
		"aborted pull before markMachineRunsDispatched must return jobs: []",
	);
	assert.notEqual(
		afterAbort?.status,
		"leased",
		"aborted pull must release the run instead of stranding it in leased with dispatchedAt=null",
	);
	if (afterAbort?.status === "waiting") {
		assert.equal(afterAbort.reranPending, true);
		assert.notEqual(afterAbort.graceDeadline, null);
	} else {
		assert.equal(afterAbort?.status, "queued");
	}
});

test("Bug 10 (NoDuplicateOrUnauthorizedDispatch): reconcileOnce does not force rerun during conn2 alive reattach and heartbeat rejects epoch=0 against epoch>=1 rerun", async (t) => {
	const h = await createHarness(t);
	await h.adoptStartedRun();

	const conn1 = newId.machineConnection();
	const reg1 = await h.coordinator.heartbeatMachine(h.machineId, {
		connectionId: conn1,
		register: true,
		contractVersion: pullContract,
		runs: [{ runId: h.runId, epoch: 0, phase: "alive" }],
	});
	assert.equal(reg1?.replaced, false);
	assert.deepEqual(reg1?.keepRunIds, [h.runId]);

	// Lease TTL elapses on conn1 (machineLeaseTtlMs = 4_500ms) while grace (10_000ms) is still active.
	h.advanceClock(5_000);

	// conn2 (same machine reconnecting with surviving process) registers with programs=ready and alive(epoch=0),
	// paused right before renewDurableRunLease.
	const pauseBeforeAliveRenew = h.trackGate(createGate());
	const conn2 = newId.machineConnection();
	const reg2Promise = h.trackBg(
		gateScope.run(
			{ beforeStore: { renewDurableRunLease: pauseBeforeAliveRenew.hook } },
			() =>
				h.coordinator.heartbeatMachine(h.machineId, {
					connectionId: conn2,
					register: true,
					contractVersion: pullContract,
					programs: readyReport(),
					runs: [{ runId: h.runId, epoch: 0, phase: "alive" }],
				}),
		),
	);
	await pauseBeforeAliveRenew.reached;

	// Concurrently reconcileOnce runs on expired conn1 lease.
	await h.coordinator.reconcileOnce();

	const midRun = await h.rawStore.durableRun(h.runId);
	assert.equal(
		midRun?.reranPending,
		false,
		"reconcileOnce must not unilaterally mark an adopted run reranPending while conn2 is registering alive",
	);

	// Resume conn2's alive reattach: surviving process keeps running without duplicate dispatch.
	pauseBeforeAliveRenew.release();
	const reg2 = await reg2Promise;
	assert.equal(reg2?.replaced, false);
	assert.deepEqual(reg2?.keepRunIds, [h.runId]);

	const pullRes = await h.coordinator.pullMachineJobs(
		h.machineId,
		h.machineName,
		{ connectionId: conn2, freeSlots: 1, waitMs: 0 },
	);
	assert.equal(
		pullRes?.jobs.length,
		0,
		"conn2 must not receive a duplicate copy of the run it already claimed alive",
	);

	// Part 2: if a rerun IS later claimed at epoch=1, a stale heartbeat reporting epoch=0 must be aborted, not kept.
	const conn3 = newId.machineConnection();
	await h.coordinator.heartbeatMachine(h.machineId, {
		connectionId: conn3,
		register: true,
		contractVersion: pullContract,
		programs: readyReport(),
		runs: [],
	});
	const rerunPull = await h.coordinator.pullMachineJobs(
		h.machineId,
		h.machineName,
		{ connectionId: conn3, freeSlots: 1, waitMs: 0 },
	);
	assert.equal(rerunPull?.jobs.length, 1);
	assert.equal(rerunPull?.jobs[0]?.epoch, 1);

	const staleEpochZeroBeat = await h.coordinator.heartbeatMachine(h.machineId, {
		connectionId: conn3,
		register: false,
		runs: [{ runId: h.runId, epoch: 0, phase: "alive" }],
	});
	assert.equal(staleEpochZeroBeat?.replaced, false);
	assert.deepEqual(staleEpochZeroBeat?.keepRunIds, []);
	assert.deepEqual(
		staleEpochZeroBeat?.abortRunIds,
		[h.runId],
		"epoch=0 heartbeat report must be aborted once the run has moved to leaseEpoch >= 1",
	);
});

test("Bug 11 (NoStrandedRun): cross-gateway reconcileOnce expiring an undelivered pull run marks reranPending=true instead of stranding in waiting", async (t) => {
	const h = await createHarness(t);
	await h.adoptStartedRun();

	const conn1 = newId.machineConnection();
	await h.coordinator.heartbeatMachine(h.machineId, {
		connectionId: conn1,
		register: true,
		contractVersion: pullContract,
		programs: readyReport(),
		runs: [],
	});

	// Gateway A claims the rerun (epoch=1) and finishes buildMachineJobForRun (startedAt!=null, dispatchedAt=null),
	// pausing before markMachineRunsDispatched.
	const pauseBeforeDispatch = h.trackGate(createGate());
	const pullPromise = h.trackBg(
		gateScope.run(
			{ beforeStore: { markMachineRunsDispatched: pauseBeforeDispatch.hook } },
			() =>
				h.coordinator.pullMachineJobs(h.machineId, h.machineName, {
					connectionId: conn1,
					freeSlots: 1,
					waitMs: 0,
				}),
		),
	);
	await pauseBeforeDispatch.reached;

	// Lease expires (machineLeaseTtlMs = 4_500ms < graceMs = 10_000ms); meanwhile a second gateway
	// (no local activePulls entry for conn1) runs reconcileOnce.
	h.advanceClock(5_000);
	const gatewayBDir = mkdtempSync(join(tmpdir(), "pupa-formal-b-"));
	const gatewayBEventStream = createLocalEventStream({ store: h.rawStore });
	const gatewayBRooms = await openRooms({
		dataDir: gatewayBDir,
		store: h.rawStore,
		log: silentLog,
		eventStream: gatewayBEventStream,
		holderId: "formal_fix_test_gateway_b",
		graceMs: h.graceMs,
		idleEvictMs: 0,
		evictSweepMs: 0,
		reconcileStartup: false,
		now: () => h.nowMs(),
	});
	const gatewayBObjects = createDirectoryObjectStore({
		dataDir: gatewayBDir,
		sweepIntervalMs: 0,
	});
	const gatewayB = createDurableRunCoordinator({
		store: h.rawStore,
		rooms: gatewayBRooms,
		eventStream: gatewayBEventStream,
		objectStore: gatewayBObjects,
		runners: { "claude-code": async () => ({ reply: "unused" }) },
		log: silentLog,
		role: "control",
		graceMs: h.graceMs,
		now: () => h.nowMs(),
	});
	await gatewayB.ready();
	t.after(async () => {
		await gatewayB.shutdown();
		await gatewayBRooms.close();
		await gatewayBObjects.close();
		await gatewayBEventStream.close();
		rmSync(gatewayBDir, { recursive: true, force: true });
	});

	// conn1 is still fresh via heartbeat, so gatewayB does not disconnect conn1; it expires the undelivered lease.
	await h.coordinator.heartbeatMachine(h.machineId, {
		connectionId: conn1,
		register: false,
		runs: [],
	});
	await gatewayB.reconcileOnce();

	const afterSweep = await h.rawStore.durableRun(h.runId);
	assert.equal(afterSweep?.status, "waiting");
	assert.equal(
		afterSweep?.reranPending,
		true,
		"reconcileOnce expiring an undelivered pull run (leaseEpoch > 0, dispatchedAt = null) must mark reranPending = true",
	);

	pauseBeforeDispatch.release();
	const abortedOrFencedPull = await pullPromise;
	assert.equal(abortedOrFencedPull?.jobs.length, 0);

	// Next pull on conn1 immediately claims and dispatches the run instead of stranding until grace expires.
	const recoveredPull = await h.coordinator.pullMachineJobs(
		h.machineId,
		h.machineName,
		{ connectionId: conn1, freeSlots: 1, waitMs: 0 },
	);
	assert.equal(recoveredPull?.jobs.length, 1);
	assert.equal(recoveredPull?.jobs[0]?.runId, h.runId);
});

test("a machine run that is lost again after one full restart fails instead of restarting forever", async (t) => {
	const h = await createHarness(t);
	const conn1 = newId.machineConnection();
	await h.coordinator.heartbeatMachine(h.machineId, {
		connectionId: conn1,
		register: true,
		contractVersion: pullContract,
		programs: readyReport(),
		runs: [],
	});
	await h.queueRun();
	const first = await h.coordinator.pullMachineJobs(
		h.machineId,
		h.machineName,
		{ connectionId: conn1, freeSlots: 1, waitMs: 0 },
	);
	assert.equal(first?.jobs.length, 1);
	assert.equal(first?.jobs[0]?.epoch, 1);

	const conn2 = newId.machineConnection();
	const lostOnce = await h.coordinator.heartbeatMachine(h.machineId, {
		connectionId: conn2,
		register: true,
		contractVersion: pullContract,
		programs: readyReport(),
		runs: [],
	});
	assert.equal(lostOnce?.replaced, false);
	const restart = await h.coordinator.pullMachineJobs(
		h.machineId,
		h.machineName,
		{ connectionId: conn2, freeSlots: 1, waitMs: 0 },
	);
	assert.equal(restart?.jobs.length, 1);
	assert.equal(restart?.jobs[0]?.epoch, 2);

	const stillThere = await h.coordinator.heartbeatMachine(h.machineId, {
		connectionId: conn2,
		register: false,
		runs: [{ runId: h.runId, epoch: 2, phase: "alive" }],
	});
	assert.deepEqual(stillThere?.keepRunIds, [h.runId]);
	assert.equal((await h.rawStore.durableRun(h.runId))?.status, "leased");

	const conn3 = newId.machineConnection();
	const lostAgain = await h.coordinator.heartbeatMachine(h.machineId, {
		connectionId: conn3,
		register: true,
		contractVersion: pullContract,
		programs: readyReport(),
		runs: [],
	});
	assert.equal(lostAgain?.replaced, false);
	const another = await h.coordinator.pullMachineJobs(
		h.machineId,
		h.machineName,
		{ connectionId: conn3, freeSlots: 1, waitMs: 0 },
	);
	assert.equal(another?.jobs.length, 0);

	const events = await h.rawStore.eventsAfter(h.deliveryId, 0);
	const restarts = events.filter(
		(event) => event.kind === "run.resumed" && event.reran === true,
	);
	assert.equal(restarts.length, 1);
	const finished = events.find(
		(event) => event.kind === "run.finished" && event.runId === h.runId,
	);
	assert.equal(finished?.kind, "run.finished");
	if (finished?.kind !== "run.finished") return;
	assert.equal(finished.outcome.kind, "failed");
	if (finished.outcome.kind !== "failed") return;
	assert.equal(finished.outcome.failure.reason, "machine-disconnected");
});
