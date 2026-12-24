import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import pg from "pg";
import { emptyContext } from "../../packages/contract/src/context.ts";
import {
	type DeliveryId,
	type MachineConnectionId,
	type MachineId,
	type MemberId,
	newId,
	type RunId,
	type UserId,
	type WorkspaceId,
} from "../../packages/contract/src/ids.ts";
import type { MachineJob } from "../../packages/contract/src/machine-api.ts";
import { defaultClaudePermissions } from "../../packages/contract/src/permissions.ts";
import { contractVersion } from "../../packages/contract/src/version.ts";
import { Email } from "../../packages/contract/src/web-api.ts";
import { defaultOrgId, type OutboxTopic, type Store } from "./store.ts";
import { openPostgresStore } from "./store-postgres.ts";
import { createTestDatabase } from "./test-postgres.ts";

type DurableRun = Awaited<ReturnType<Store["unfinishedDurableRuns"]>>[number];

const roomHolder = "room-holder";

export function at(seconds: number) {
	return new Date(Date.UTC(2026, 11, 22, 9) + seconds * 1000).toISOString();
}

// Times are seconds from now, which is at(0).
export interface RunState {
	status: DurableRun["status"];
	cancelled: boolean;
	dispatched: boolean;
	rerun: boolean;
	started: boolean;
	grace: number | null;
	lease: number | null;
	restarted?: boolean;
	sentAt?: number;
}

export type Host = "server" | "server, was mine" | "mine" | "theirs";

export interface RunPlan extends RunState {
	seq: number;
	host: Host;
	runner: "claude-code" | "codex";
}

export interface EntryPlan {
	seq: number | null;
	topic: OutboxTopic;
	handled: boolean;
	names: "no run" | "a run still to insert" | "an inserted run";
}

export interface QueuedRun extends RunPlan {
	id: RunId;
	agentId: MemberId;
}

export interface World {
	store: Store;
	ownerId: UserId;
	url: string;
	db: pg.Client;
	room: DeliveryId;
	otherRoom: DeliveryId;
	roomEpoch: number;
	mine: MachineId;
	theirs: MachineId;
	connection: MachineConnectionId;
	theirConnection: MachineConnectionId;
}

export async function openWorld(t: TestContext): Promise<World> {
	const url = await createTestDatabase();
	const store = await openPostgresStore(url);
	t.after(() => store.close());
	const db = new pg.Client({ connectionString: url });
	await db.connect();
	t.after(() => db.end());

	const ownerId = await insertOwner(store);
	const mine = await connectNewMachine(store, ownerId);
	const theirs = await connectNewMachine(store, ownerId);
	const [room, otherRoom] = [newId.delivery(), newId.delivery()];
	for (const id of [room, otherRoom]) {
		await store.insertDelivery({
			id,
			title: "Queue",
			brief: "",
			ownerId: newId.member(),
			createdAt: at(-60),
			orgId: defaultOrgId,
		});
	}
	const lease = await store.acquireRoomLease(
		room,
		roomHolder,
		at(-60),
		at(3_600),
	);
	assert.ok(lease);
	return {
		store,
		ownerId,
		url,
		db,
		room,
		otherRoom,
		roomEpoch: lease.epoch,
		mine: mine.id,
		theirs: theirs.id,
		connection: mine.connection,
		theirConnection: theirs.connection,
	};
}

export async function insertOwner(store: Store) {
	const id = newId.user();
	const email = Email.parse(`${id}@example.com`);
	await store.insertUser(
		{ user: { id, email, displayName: "Owner" }, passwordHash: "unused" },
		at(-60),
	);
	return id;
}

export async function connectNewMachine(store: Store, ownerId: UserId) {
	const id = newId.machine();
	const connection = newId.machineConnection();
	await store.insertMachine(
		{ id, ownerId, name: id, createdAt: at(-60) },
		`hash_${id}`,
	);
	await connectMachine(store, id, connection);
	return { id, connection };
}

export async function connectMachine(
	store: Store,
	id: MachineId,
	connectionId: MachineConnectionId,
) {
	return store.heartbeatMachine({
		register: true,
		id,
		connectionId,
		contractVersion: String(contractVersion.machine),
		at: at(-60),
	});
}

export async function waitsForLock({ db }: Pick<World, "db">) {
	const { rows } = await db.query<{ count: number }>(
		"SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
	);
	return rows[0]?.count === 1;
}

export async function emptyWorld({ db }: World) {
	await db.query("DELETE FROM durable_runs");
	await db.query("DELETE FROM outbox");
	await db.query("DELETE FROM workspaces");
}

export async function insertRun(store: Store, world: World, run: QueuedRun) {
	const onMachine = run.host === "mine" || run.host === "theirs";
	const machineId = run.host === "theirs" ? world.theirs : world.mine;
	const inserted = await store.insertDurableRun({
		id: run.id,
		deliveryId: world.room,
		agentId: run.agentId,
		triggerMessageId: newId.message(),
		queuedSeq: run.seq,
		hostKind: onMachine ? "machine" : "server",
		machineId: run.host === "server" ? null : machineId,
		machineName: null,
		runner: run.runner,
		nextBatch: 3,
		createdAt: at(-60),
	});
	assert.equal(inserted, true);
}

export const firstJob: MachineJob = {
	runId: newId.run(),
	prompt: "First prompt",
	systemPrompt: "",
	workspace: {
		id: newId.workspace(),
		backing: { kind: "remote-desk" },
		syncMode: "manual",
		pullBeforeRun: false,
		pushAfterRun: false,
		remoteRevision: 0,
		artifacts: [],
	},
	agent: {
		runner: "claude-code",
		model: "claude-sonnet-5-5",
		permissions: defaultClaudePermissions,
	},
};

export async function bringTo(
	store: Store,
	runId: RunId,
	state: RunState,
	{ epoch, holder }: { epoch: number; holder?: string } = { epoch: 0 },
) {
	const updatedAt = at(-50);
	if (state.started) {
		await store.updateDurableRunStart({
			runId,
			epoch,
			startedAt: at(-55),
			seenContext: emptyContext,
			job: firstJob,
			preserveGrace: true,
			updatedAt,
		});
	}
	await store.renewDurableRunLease({
		runId,
		epoch,
		leaseHolder: holder,
		status: state.status === "finished" ? "leased" : state.status,
		leaseExpiresAt: state.lease === null ? null : at(state.lease),
		dispatchedAt: state.dispatched ? at(state.sentAt ?? -52) : null,
		reranPending: state.rerun,
		fullRestarts: state.restarted ? 1 : 0,
		graceSince: state.grace === null ? null : at(-51),
		graceDeadline: state.grace === null ? null : at(state.grace),
		updatedAt,
	});
	if (state.cancelled) await store.requestDurableRunCancel(runId, updatedAt);
	if (state.status === "finished") {
		await store.settleDurableRun({ runId, updatedAt });
	}
	const run = await store.durableRun(runId);
	assert.deepEqual(
		{
			status: run?.status,
			cancelled: run?.cancelRequested,
			sentAt: run?.dispatchedAt,
			rerun: run?.reranPending,
			startedAt: run?.startedAt,
			grace: run?.graceDeadline,
			lease: run?.leaseExpiresAt,
			restarts: run?.fullRestarts,
			epoch: run?.leaseEpoch,
			holder: run?.leaseHolder,
		},
		{
			status: state.status,
			cancelled: state.cancelled,
			sentAt: state.dispatched ? at(state.sentAt ?? -52) : null,
			rerun: state.rerun,
			startedAt: state.started ? at(-55) : null,
			grace: state.grace === null ? null : at(state.grace),
			lease:
				state.lease === null || state.status === "finished"
					? null
					: at(state.lease),
			restarts: state.restarted ? 1 : 0,
			epoch,
			holder: holder ?? null,
		},
	);
}

export async function announce(
	store: Store,
	{ room, roomEpoch }: World,
	agentId: MemberId,
	entries: EntryPlan[],
	insertedRun: RunId,
) {
	const items = entries.map(({ seq, topic, names }) => {
		const named = names === "an inserted run" ? insertedRun : newId.run();
		return {
			id: `obx_${newId.run()}`,
			topic,
			deliveryId: room,
			agentId,
			runId: names === "no run" ? undefined : named,
			eventSeq: seq ?? undefined,
			payload: {},
			createdAt: at(-60),
		};
	});
	await store.appendRoomEvents({
		deliveryId: room,
		holderId: roomHolder,
		epoch: roomEpoch,
		events: [],
		outboxItems: items,
	});
	for (const [index, { id }] of items.entries()) {
		if (entries[index]?.handled) await store.completeOutbox(id, at(-50));
	}
}

export async function insertWorkspace(
	{ store }: World,
	deliveryId: DeliveryId,
	memberId: MemberId,
): Promise<WorkspaceId> {
	const id = newId.workspace();
	await store.insertWorkspace({
		id,
		deliveryId,
		memberId,
		hostKind: "server",
		machineId: null,
		backing: { kind: "remote-desk" },
		syncMode: "manual",
		createdAt: at(-60),
		updatedAt: at(-60),
	});
	return id;
}

export async function startServerSync(
	store: Store,
	deliveryId: DeliveryId,
	workspaceId: WorkspaceId,
	claimImmediately = true,
) {
	const { kind } = await store.enqueueOrClaimServerWorkspaceSync({
		id: newId.workspaceSync(),
		workspaceId,
		deliveryId,
		direction: "pull",
		requestedBy: null,
		claimOwner: "sync-worker",
		createdAt: at(-50),
		claimImmediately,
	});
	assert.equal(kind, claimImmediately ? "claimed" : "queued");
}

export async function startMachineSync(
	store: Store,
	{ room, mine }: World,
	workspaceId: WorkspaceId,
) {
	await store.enqueueWorkspaceSync({
		id: newId.workspaceSync(),
		workspaceId,
		deliveryId: room,
		machineId: mine,
		direction: "pull",
		requestedBy: null,
		createdAt: at(-50),
	});
	const started = await store.claimPendingWorkspaceSyncs(mine, at(-50));
	assert.equal(started.length, 1);
}
