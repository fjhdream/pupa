import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import pg from "pg";
import {
	type DeliveryId,
	type MachineId,
	newId,
	type WorkspaceId,
} from "../../../../packages/contract/src/ids.ts";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import { contractVersion } from "../../../../packages/contract/src/version.ts";
import { Email } from "../../../../packages/contract/src/web-api.ts";
import { MountName } from "../../../../packages/contract/src/workspaces.ts";
import {
	connectMachine,
	openWorld,
	type World,
	waitsForLock,
} from "../../run-queue-testing.ts";
import { defaultOrgId, type OutboxInsert } from "../../store.ts";
import { openPostgresStore } from "../../store-postgres.ts";
import { createTestDatabase } from "../../test-postgres.ts";
import { eventually } from "../../testing.ts";
import type { DurableRunInsert } from "./rows.ts";

const at = (second: number) =>
	new Date(Date.UTC(2026, 10, 28, 9, 0, second)).toISOString();

const delivery = (title: string, createdAt: string) => ({
	id: newId.delivery(),
	title,
	brief: "",
	ownerId: newId.member(),
	createdAt,
	orgId: defaultOrgId,
});

test("steps from a lease that another gateway reclaims between the read and the write are fenced", async (t) => {
	const url = await createTestDatabase();
	const store = await openPostgresStore(url);
	t.after(() => store.close());
	const gateway = new pg.Client({ connectionString: url });
	await gateway.connect();
	t.after(() => gateway.end());
	const room = delivery("reclaim-race", at(1));
	await store.insertDelivery(room);
	const runId = newId.run();
	await store.insertDurableRun({
		id: runId,
		deliveryId: room.id,
		agentId: newId.member(),
		triggerMessageId: newId.message(),
		hostKind: "server",
		machineId: null,
		machineName: null,
		runner: "claude-code",
		createdAt: at(2),
	});
	assert.equal(
		(await store.claimServerRun("worker-1", at(3), at(30)))?.leaseEpoch,
		1,
	);

	await gateway.query("BEGIN");
	await gateway.query(
		"UPDATE durable_runs SET lease_epoch = 2, lease_holder = 'worker-2' WHERE id = $1",
		[runId],
	);
	const recorded = store.recordDurableRunSteps({
		runId,
		epoch: 1,
		batch: 0,
		count: 3,
		maxSteps: 100,
		updatedAt: at(4),
	});
	await eventually(async () => {
		const waiting = await gateway.query<{ count: number }>(
			"SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
		);
		return waiting.rows[0]?.count === 1;
	}, "the step write waits on the reclaim");
	await gateway.query("COMMIT");

	assert.deepEqual(await recorded, { kind: "fenced" });
	const run = await store.durableRun(runId);
	assert.deepEqual(
		{ epoch: run?.leaseEpoch, steps: run?.stepCount },
		{ epoch: 2, steps: 0 },
	);
});

async function openRoom(t: TestContext, options = "") {
	const url = `${await createTestDatabase()}${options}`;
	const store = await openPostgresStore(url);
	t.after(() => store.close());
	const room = delivery("runs", at(1));
	await store.insertDelivery(room);
	function run(fields: Partial<DurableRunInsert> = {}): DurableRunInsert {
		return {
			id: newId.run(),
			deliveryId: room.id,
			agentId: newId.member(),
			triggerMessageId: newId.message(),
			hostKind: "server",
			machineId: null,
			machineName: null,
			runner: "claude-code",
			createdAt: at(1),
			...fields,
		};
	}
	return { url, store, room, run };
}

test("a run inserted or cancelled without its queue position takes it from its own outbox entry", async (t) => {
	const { store, room, run } = await openRoom(t);
	const lease = await store.acquireRoomLease(room.id, "room", at(1), at(60));
	assert.ok(lease);
	async function announce(entry: Partial<OutboxInsert>) {
		await store.appendRoomEvents({
			deliveryId: room.id,
			holderId: "room",
			epoch: lease?.epoch ?? 0,
			events: [],
			outboxItems: [
				{
					topic: "run.queued",
					deliveryId: room.id,
					payload: {},
					createdAt: at(1),
					...entry,
				},
			],
		});
	}

	async function insert(entry: DurableRunInsert) {
		await store.insertDurableRun(entry);
	}
	async function cancel(entry: DurableRunInsert) {
		await store.tombstoneDurableRunCancel(entry, at(2));
	}
	for (const write of [insert, cancel]) {
		const [announced, unplaced, unannounced] = [run(), run(), run()];
		await announce({ runId: unplaced.id });
		await announce({ runId: announced.id });
		await announce({ runId: announced.id, eventSeq: 7 });
		await announce({ runId: newId.run(), eventSeq: 9 });
		const placed = run({ queuedSeq: 3 });
		await announce({ runId: placed.id, eventSeq: 5 });
		const positions = [];
		for (const entry of [announced, unplaced, unannounced, placed]) {
			await write(entry);
			positions.push((await store.durableRun(entry.id))?.queuedSeq);
		}
		assert.deepEqual(positions, [7, 0, 0, 3], write.name);
	}
});

test("a cancel that arrives after a run ended leaves the run as it ended", async (t) => {
	const { store, run } = await openRoom(t);
	const ended = run();
	await store.insertDurableRun(ended);
	const settled = await store.settleDurableRun({
		runId: ended.id,
		updatedAt: at(2),
	});
	await store.tombstoneDurableRunCancel(ended, at(3));
	assert.deepEqual(await store.durableRun(ended.id), settled);
});

test("a server claim waits only for the workspace its run uses", async (t) => {
	// The claim under test never waits for a lock, so this limit only ends one
	// that does.
	const { url, store, room, run } = await openRoom(
		t,
		"?options=-c%20lock_timeout%3D2000",
	);
	const other = await openPostgresStore(url);
	t.after(() => other.close());
	const otherRoom = delivery("another room", at(1));
	await store.insertDelivery(otherRoom);
	const queued = run();
	await store.insertDurableRun(queued);
	const workspaces: Array<{
		workspaceId: WorkspaceId;
		deliveryId: DeliveryId;
	}> = [];
	for (const [deliveryId, memberId] of [
		[room.id, queued.agentId],
		[room.id, newId.member()],
		[otherRoom.id, queued.agentId],
	] as const) {
		const id = newId.workspace();
		await store.insertWorkspace({
			id,
			deliveryId,
			memberId,
			hostKind: "server",
			machineId: null,
			backing: { kind: "remote-desk" },
			syncMode: "manual",
			createdAt: at(1),
			updatedAt: at(1),
		});
		workspaces.push({ workspaceId: id, deliveryId });
	}

	const claimed = await other.transaction("runs", async () => {
		for (const workspace of workspaces.slice(1)) {
			await other.enqueueOrClaimServerWorkspaceSync({
				...workspace,
				id: newId.workspaceSync(),
				direction: "pull",
				requestedBy: null,
				claimOwner: "sync-worker",
				createdAt: at(2),
				claimImmediately: true,
			});
		}
		return store.claimServerRun("worker-1", at(3), at(30));
	});
	assert.equal(claimed?.id, queued.id);
});

async function openMachine(t: TestContext) {
	const opened = await openRoom(t);
	const { store, run } = opened;
	const ownerId = newId.user();
	await store.insertUser(
		{
			user: {
				id: ownerId,
				email: Email.parse("grace@example.com"),
				displayName: "Grace",
			},
			passwordHash: "unused",
		},
		at(1),
	);
	async function addMachine() {
		const id = newId.machine();
		await store.insertMachine(
			{ id, ownerId, name: "Box", createdAt: at(1) },
			`hash_${id}`,
		);
		return id;
	}
	async function connect(id: MachineId) {
		const connectionId = newId.machineConnection();
		await store.heartbeatMachine({
			register: true,
			id,
			connectionId,
			contractVersion: String(contractVersion.machine),
			at: at(2),
		});
		return connectionId;
	}
	async function reconnectedMachine() {
		const id = await addMachine();
		const dropped = await connect(id);
		await store.disconnectMachineSession({
			id,
			connectionId: dropped,
			at: at(2),
			graceMs: 48_000,
		});
		const connectionId = await connect(id);
		assert.equal(await graceOf(id), at(50));
		return { id, dropped, connectionId };
	}
	async function graceOf(id: MachineId) {
		return (await store.machineState(id))?.graceUntil;
	}
	function runOn(machineId: MachineId) {
		return run({ hostKind: "machine", machineId });
	}
	return {
		...opened,
		ownerId,
		addMachine,
		connect,
		reconnectedMachine,
		graceOf,
		runOn,
	};
}

test("sending a job ends its machine's grace unless another run there still waits out the drop", async (t) => {
	const { store, reconnectedMachine, graceOf, runOn } = await openMachine(t);
	const unrelated = await reconnectedMachine();
	const bystander = await reconnectedMachine();
	const away = runOn(bystander.id);
	await store.insertDurableRun(away);
	await store.renewDurableRunLease({
		runId: away.id,
		epoch: 0,
		status: "waiting",
		leaseExpiresAt: null,
		updatedAt: at(3),
	});

	for (const [status, graceAfter] of [
		["queued", null],
		["leased", null],
		["waiting", at(50)],
		["settling", at(50)],
	] as const) {
		const { id: machineId, connectionId } = await reconnectedMachine();
		const other = runOn(machineId);
		await store.insertDurableRun(other);
		await store.renewDurableRunLease({
			runId: other.id,
			epoch: 0,
			status,
			leaseExpiresAt: null,
			updatedAt: at(3),
		});
		const job = runOn(machineId);
		await store.insertDurableRun(job);
		const [lease] = await store.claimMachineRuns({
			machineId,
			connectionId,
			readyRunners: ["claude-code"],
			limit: 1,
			onlyRunId: job.id,
			nowIso: at(4),
			leaseExpiresAtIso: at(30),
		});
		assert.ok(lease);
		async function send(epoch: number) {
			const sent = await store.markMachineRunsDispatched({
				runs: [{ runId: job.id, epoch }],
				connectionId,
				dispatchedAt: at(5),
				leaseExpiresAt: at(30),
			});
			return [...sent];
		}
		assert.deepEqual(await send(lease.leaseEpoch - 1), []);
		assert.equal(await graceOf(machineId), at(50));
		assert.deepEqual(await send(lease.leaseEpoch), [job.id]);
		assert.equal(await graceOf(machineId), graceAfter, status);
	}
	assert.equal(await graceOf(bystander.id), at(50));
	assert.equal(await graceOf(unrelated.id), at(50));
});

test("a machine gets a grace only while it is away, and only one that has not passed", async (t) => {
	const { store, addMachine, connect, graceOf } = await openMachine(t);
	const [away, other, connected] = [
		await addMachine(),
		await addMachine(),
		await addMachine(),
	];
	await connect(connected);

	await store.noteMachineGrace(away, at(10), at(10));
	await store.noteMachineGrace(away, at(10), at(11));
	assert.equal(await graceOf(away), null);
	await store.noteMachineGrace(away, at(10), at(9));
	await store.noteMachineGrace(connected, at(10), at(9));
	assert.deepEqual(
		[await graceOf(away), await graceOf(other), await graceOf(connected)],
		[at(10), null, null],
	);
});

test("only the current session of a machine can end its grace, and ends no other machine's", async (t) => {
	const { store, reconnectedMachine, graceOf } = await openMachine(t);
	const machine = await reconnectedMachine();
	const other = await reconnectedMachine();
	await store.clearMachineGrace(machine.id, machine.dropped);
	assert.equal(await graceOf(machine.id), at(50));
	await store.clearMachineGrace(machine.id, machine.connectionId);
	assert.deepEqual(
		[await graceOf(machine.id), await graceOf(other.id)],
		[null, at(50)],
	);

	const third = await reconnectedMachine();
	await store.clearMachineGrace(third.id);
	assert.deepEqual(
		[await graceOf(third.id), await graceOf(other.id)],
		[null, at(50)],
	);
});

test("a heartbeat speaks for the current session, and for a new one that registers", async (t) => {
	const { store, ownerId, addMachine, connect } = await openMachine(t);
	const programs = readyReport();
	const fewer = {
		...programs,
		codex: { installed: false, loggedIn: false, hint: "Install it." },
	};
	const mounts = [{ name: MountName.parse("docs"), label: "Docs" }];
	const others = [{ name: MountName.parse("site"), label: "Site" }];
	const before = { contractVersion: "2.0.0", programs, mounts };
	const news = { contractVersion: "2.4.0", programs: fewer, mounts: others };
	const refused = { previousConnectionId: null, hurry: false };

	for (const current of ["none", "own", "another"] as const) {
		for (const register of [undefined, false, true]) {
			for (const body of [{}, news]) {
				for (const hurry of [false, true]) {
					const id = await addMachine();
					const own = await connect(id);
					const another = newId.machineConnection();
					const connectionId = current === "another" ? another : own;
					await store.heartbeatMachine({
						id,
						connectionId,
						register: true,
						at: at(3),
						...before,
					});
					if (current === "none") {
						await store.disconnectMachineSession({
							id,
							connectionId,
							at: at(3),
							graceMs: 0,
						});
					}
					if (hurry) await store.requestMachineReconnect(id);
					const old = await store.machineState(id);
					const answer = await store.heartbeatMachine({
						id,
						connectionId: own,
						register,
						at: at(4),
						...body,
					});
					const now = await store.machineState(id);
					const scene = { current, register, hurry, body };
					if (register !== true && current !== "own") {
						const gone = { replaced: false, expired: true, ...refused };
						assert.deepEqual(
							{ scene, answer, now },
							{
								scene,
								answer:
									current === "none" ? gone : { replaced: true, ...refused },
								now: old,
							},
						);
						continue;
					}
					assert.deepEqual(
						{ scene, answer, now },
						{
							scene,
							answer: {
								replaced: false,
								previousConnectionId: current === "another" ? another : null,
								hurry,
							},
							now: {
								...old,
								connectionId: own,
								lastSeenAt: at(4),
								// A session that registers has yet to look for its programs.
								...(register === true ? { programs: null } : {}),
								...body,
							},
						},
					);
				}
			}
		}
	}

	const revoked = await addMachine();
	const connectionId = await connect(revoked);
	await store.revokeMachine(revoked, ownerId, at(3));
	assert.equal(
		await store.heartbeatMachine({
			id: revoked,
			connectionId,
			register: true,
			at: at(4),
		}),
		null,
	);
});

async function duringTakeover<T>(
	t: TestContext,
	call: (world: World) => Promise<T>,
) {
	const world = await openWorld(t);
	const gateway = await openPostgresStore(world.url);
	t.after(() => gateway.close());
	const newcomer = newId.machineConnection();
	const { waiting } = await gateway.transaction("machines", async () => {
		await connectMachine(gateway, world.mine, newcomer);
		const waiting = call(world);
		await eventually(
			() => waitsForLock(world),
			"the call waits for the machine",
		);
		return { waiting };
	});
	const answer = await waiting;
	const machine = await world.store.machineState(world.mine);
	return { answer, newcomer, connected: machine?.connectionId };
}

test("a session that leaves while another takes over does not end the new one", async (t) => {
	const { answer, newcomer, connected } = await duringTakeover(
		t,
		({ store, mine, connection }) =>
			store.disconnectMachineSession({
				id: mine,
				connectionId: connection,
				at: at(3),
				graceMs: 10_000,
			}),
	);
	assert.equal(answer, undefined);
	assert.equal(connected, newcomer);
});

test("of two sessions that connect at once, the later one replaces the earlier", async (t) => {
	const last = newId.machineConnection();
	const { answer, newcomer, connected } = await duringTakeover(
		t,
		({ store, mine }) => connectMachine(store, mine, last),
	);
	assert.equal(answer?.previousConnectionId, newcomer);
	assert.equal(connected, last);
});
