import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Handle } from "../../../../packages/contract/src/events.ts";
import {
	type DeliveryId,
	type MachineConnectionId,
	type MachineId,
	type MemberId,
	newId,
	type RunId,
} from "../../../../packages/contract/src/ids.ts";
import { defaultClaudePermissions } from "../../../../packages/contract/src/permissions.ts";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import { contractVersion } from "../../../../packages/contract/src/version.ts";
import { Email, type User } from "../../../../packages/contract/src/web-api.ts";
import { createLogger } from "../../../runtime/log.ts";
import { createLocalEventStream } from "../../event-stream.ts";
import {
	announce,
	at,
	emptyWorld,
	type Host,
	insertRun,
	insertWorkspace,
	openWorld,
} from "../../run-queue-testing.ts";
import { defaultOrgId, type Store } from "../../store.ts";
import { openPostgresStore } from "../../store-postgres.ts";
import { createTestDatabase } from "../../test-postgres.ts";
import { createDirectoryObjectStore } from "../images/object-store.ts";
import { openRooms } from "../rooms/rooms.ts";
import {
	createDurableRunCoordinator,
	type DurableRunCoordinator,
} from "./durable-runs.ts";

const machineName = "Idle-Box";

interface IdleMachine {
	store: Store;
	coordinator: DurableRunCoordinator;
	user: User;
	machineId: MachineId;
	connectionId: MachineConnectionId;
	deliveryId: DeliveryId;
	agentId: MemberId;
	runId: RunId;
	calls: string[];
	afterIdleCheck: { run?: () => Promise<void> };
	iso(offsetMs?: number): string;
	advance(ms: number): void;
	queueRun(): Promise<void>;
}

async function idleMachine(t: TestContext): Promise<IdleMachine> {
	t.mock.timers.enable({ apis: ["setInterval"] });
	t.after(() => t.mock.timers.reset());
	const dir = mkdtempSync(join(tmpdir(), "pupa-idle-pull-"));
	let clock = Date.parse("2026-12-22T00:00:00.000Z");
	function iso(offsetMs = 0) {
		return new Date(clock + offsetMs).toISOString();
	}
	const log = createLogger(() => {});
	const store = await openPostgresStore(await createTestDatabase());
	const calls: string[] = [];
	const afterIdleCheck: IdleMachine["afterIdleCheck"] = {};
	const watched = new Proxy(store, {
		get(target, prop, receiver) {
			const value: unknown = Reflect.get(target, prop, receiver);
			if (typeof value !== "function") return value;
			return async (...args: unknown[]) => {
				calls.push(String(prop));
				const result: unknown = await value.apply(target, args);
				if (prop === "touchIdleMachine") await afterIdleCheck.run?.();
				return result;
			};
		},
	});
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
		holderId: "idle_pull_test",
		graceMs: 10_000,
		idleEvictMs: 0,
		evictSweepMs: 0,
		reconcileStartup: false,
		now: () => clock,
	});
	const coordinator = createDurableRunCoordinator({
		store: watched,
		rooms,
		eventStream,
		objectStore,
		runners: { "claude-code": async () => ({ reply: "unused" }) },
		log,
		role: "control",
		graceMs: 10_000,
		heartbeatMs: 25_000,
		now: () => clock,
	});
	await coordinator.ready();
	t.after(async () => {
		await coordinator.shutdown();
		await rooms.close();
		await eventStream.close();
		await objectStore.close();
		await store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const user: User = {
		id: newId.user(),
		email: Email.parse("idle@example.com"),
		displayName: "Idle Tester",
	};
	await store.insertUser({ user, passwordHash: "unused" }, iso());
	const machineId = newId.machine();
	await store.insertMachine(
		{ id: machineId, ownerId: user.id, name: machineName, createdAt: iso() },
		`hash_${machineId}`,
	);
	const created = await rooms.create(
		user,
		{ title: "Idle pull", brief: "" },
		{ id: defaultOrgId },
	);
	assert.ok(created.ok);
	const deliveryId = created.delivery.id;
	const agentId = newId.member();
	const runId = newId.run();
	await rooms.withRoom(deliveryId, (room) =>
		room.append([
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
		]),
	);
	const connectionId = newId.machineConnection();
	await coordinator.heartbeatMachine(machineId, {
		connectionId,
		register: true,
		contractVersion: String(contractVersion.machine),
		programs: readyReport(),
		runs: [],
	});
	calls.length = 0;

	return {
		store,
		coordinator,
		user,
		machineId,
		connectionId,
		deliveryId,
		agentId,
		runId,
		calls,
		afterIdleCheck,
		iso,
		advance: (ms) => {
			clock += ms;
		},
		queueRun: async () => {
			await rooms.withRoom(deliveryId, async (room) => {
				const owner = room.state().members.find((m) => m.kind === "human");
				assert.ok(owner);
				const triggerMessageId = newId.message();
				await room.append([
					{
						kind: "message.posted",
						message: {
							id: triggerMessageId,
							authorId: owner.id,
							body: "@claude run task",
							mentions: [agentId],
						},
					},
					{
						kind: "run.queued",
						run: { id: runId, agentId, triggerMessageId },
					},
				]);
			});
			await coordinator.drainOutboxOnce();
		},
	};
}

function checkIdle(m: IdleMachine, connectionId = m.connectionId) {
	return m.store.touchIdleMachine({
		id: m.machineId,
		connectionId,
		at: m.iso(),
		staleSyncBefore: m.iso(-30_000),
	});
}

test("an idle long poll costs one store call and still marks the machine seen", async (t) => {
	const m = await idleMachine(t);
	m.advance(3_000);

	const pulled = await m.coordinator.pullMachineJobs(m.machineId, machineName, {
		connectionId: m.connectionId,
		freeSlots: 1,
		waitMs: 40,
	});

	assert.deepEqual(pulled, {
		replaced: false,
		jobs: [],
		abortRunIds: [],
		syncTasks: [],
	});
	assert.deepEqual(m.calls, ["touchIdleMachine"]);
	const seen = await m.store.machineState(m.machineId);
	assert.equal(seen?.lastSeenAt, m.iso());
	assert.equal(seen?.graceUntil, null);
});

test("a run queued right after the idle check wakes the same long poll", async (t) => {
	const m = await idleMachine(t);
	m.afterIdleCheck.run = m.queueRun;

	const pulled = await m.coordinator.pullMachineJobs(
		m.machineId,
		machineName,
		{ connectionId: m.connectionId, freeSlots: 1, waitMs: 30_000 },
		{ signal: AbortSignal.timeout(20_000) },
	);

	assert.deepEqual(
		pulled?.jobs.map((job) => job.runId),
		[m.runId],
	);
});

test("the idle check refuses another connection, a pending or stale sync, an open run and a revoked machine", async (t) => {
	const m = await idleMachine(t);
	assert.equal(await checkIdle(m), true);
	const seenAt = m.iso();
	m.advance(1_000);
	assert.equal(await checkIdle(m, newId.machineConnection()), false);

	const workspaceId = newId.workspace();
	await m.store.insertWorkspace({
		id: workspaceId,
		deliveryId: m.deliveryId,
		memberId: m.agentId,
		hostKind: "machine",
		machineId: m.machineId,
		backing: { kind: "remote-desk" },
		syncMode: "manual",
		createdAt: m.iso(),
		updatedAt: m.iso(),
	});
	const sync = await m.store.enqueueWorkspaceSync({
		id: newId.workspaceSync(),
		workspaceId,
		deliveryId: m.deliveryId,
		machineId: m.machineId,
		direction: "pull",
		requestedBy: m.agentId,
		createdAt: m.iso(),
	});
	assert.equal(await checkIdle(m), false);
	assert.equal(
		(await m.store.machineState(m.machineId))?.lastSeenAt,
		seenAt,
		"a refused check writes nothing",
	);

	await m.store.claimPendingWorkspaceSyncs(m.machineId, m.iso());
	assert.equal(await checkIdle(m), true);
	m.advance(30_000);
	assert.equal(await checkIdle(m), false);
	await m.store.completeWorkspaceSync({
		syncId: sync.id,
		machineId: m.machineId,
		ok: false,
		error: "done",
		updatedAt: m.iso(),
	});
	assert.equal(await checkIdle(m), true);

	await m.queueRun();
	assert.equal(await checkIdle(m), false);
	const pulled = await m.coordinator.pullMachineJobs(m.machineId, machineName, {
		connectionId: m.connectionId,
		freeSlots: 1,
		waitMs: 0,
	});
	assert.equal(pulled?.jobs.length, 1);
	assert.equal(await checkIdle(m), false);

	await m.store.revokeMachine(m.machineId, m.user.id, m.iso());
	assert.equal(await checkIdle(m), false);
});

test("the idle check minds open entries, and only this machine's open runs and syncs", async (t) => {
	const world = await openWorld(t);
	const { store, mine, theirs, connection, room } = world;
	await store.recordMachinePrograms({
		id: mine,
		connectionId: connection,
		programs: readyReport(),
		at: at(-60),
	});

	async function addEntry() {
		await announce(
			store,
			world,
			newId.member(),
			[{ seq: 1, topic: "run.queued", handled: false, names: "no run" }],
			newId.run(),
		);
	}
	async function claimEntryUntil(until: string) {
		const claimed = await store.claimOutbox("gateway", at(-30), until, 1);
		assert.equal(claimed.length, 1);
	}
	async function addRun(host: Host) {
		const id = newId.run();
		await insertRun(store, world, {
			id,
			agentId: newId.member(),
			seq: 1,
			host,
			runner: "claude-code",
			status: "queued",
			cancelled: false,
			dispatched: false,
			rerun: false,
			started: false,
			grace: null,
			lease: null,
		});
		return id;
	}
	async function addSync(machineId: MachineId) {
		const { id } = await store.enqueueWorkspaceSync({
			id: newId.workspaceSync(),
			workspaceId: await insertWorkspace(world, room, newId.member()),
			deliveryId: room,
			machineId,
			direction: "pull",
			requestedBy: null,
			createdAt: at(-50),
		});
		return id;
	}

	const cases: Array<[string, boolean, () => Promise<unknown>]> = [
		["nothing", true, async () => undefined],
		["an entry nobody took", false, addEntry],
		[
			"an entry a gateway is handling",
			true,
			async () => {
				await addEntry();
				await claimEntryUntil(at(1));
			},
		],
		[
			"an entry whose gateway ran out of time",
			false,
			async () => {
				await addEntry();
				await claimEntryUntil(at(0));
			},
		],
		["a run here", false, () => addRun("mine")],
		["a run on another machine", true, () => addRun("theirs")],
		["a run on the server", true, () => addRun("server, was mine")],
		[
			"a finished run here",
			true,
			async () => {
				const runId = await addRun("mine");
				await store.settleDurableRun({ runId, updatedAt: at(-40) });
			},
		],
		["a sync here", false, () => addSync(mine)],
		["a sync on another machine", true, () => addSync(theirs)],
		[
			"a sync that ended here long ago",
			true,
			async () => {
				await store.completeWorkspaceSync({
					syncId: await addSync(mine),
					machineId: mine,
					ok: true,
					updatedAt: at(-45),
				});
			},
		],
	];
	const idle: Record<string, boolean> = {};
	for (const [what, , add] of cases) {
		await emptyWorld(world);
		await add();
		idle[what] = await store.touchIdleMachine({
			id: mine,
			connectionId: connection,
			at: at(0),
			staleSyncBefore: at(-30),
		});
	}
	assert.deepEqual(
		idle,
		Object.fromEntries(cases.map(([what, expected]) => [what, expected])),
	);
});
