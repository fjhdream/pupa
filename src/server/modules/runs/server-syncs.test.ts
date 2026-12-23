import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	newId,
	type WorkspaceSyncId,
} from "../../../../packages/contract/src/ids.ts";
import { workspaceOfMember } from "../../../../packages/contract/src/room.ts";
import type { SyncDirection } from "../../../../packages/contract/src/workspaces.ts";
import {
	createGate,
	type GateHooks,
	type Gateway,
	gateScope,
	once,
	openGateway,
} from "../../gateway-testing.ts";
import { at } from "../../run-queue-testing.ts";
import { sha256OfBytes } from "../images/index.ts";
import {
	serverWorkspaceRoot,
	workspaceUpdatedEvent,
} from "../workspaces/index.ts";

const remote = new TextEncoder().encode("From the room");
const sha256 = sha256OfBytes(remote);

type Workspace = Awaited<ReturnType<typeof addWorkspace>>;

// The room has a file for the agent, and shows an old error.
async function addWorkspace(
	{ store, objectStore, rooms, deliveryId, dataDir }: Gateway,
	{ isFileLost = false } = {},
) {
	const [id, agentId] = [newId.workspace(), newId.member()];
	const workspace = await store.insertWorkspace({
		id,
		deliveryId,
		memberId: agentId,
		hostKind: "server",
		machineId: null,
		backing: { kind: "remote-desk" },
		syncMode: "manual",
		createdAt: at(-60),
		updatedAt: at(-60),
	});
	const mediaType = "text/plain";
	await store.commitWorkspaceManifest({
		id,
		expectedRevision: 0,
		files: [
			{ path: "remote.txt", bytes: remote.byteLength, sha256, mediaType },
		],
		syncedAt: at(-50),
	});
	const key = objectStore.workspaceBlobKey(id, sha256);
	if (!isFileLost) await objectStore.putObject(key, remote, mediaType);
	await rooms.withRoom(deliveryId, (room) =>
		room.append([
			workspaceUpdatedEvent(workspace, { lastSyncError: "An old error" }),
		]),
	);
	return { id, agentId, root: serverWorkspaceRoot(dataDir, id) };
}

async function askForSync(
	{ store, coordinator, deliveryId }: Gateway,
	workspace: Workspace,
	direction: SyncDirection,
	hooks: GateHooks = {},
) {
	const { kind, ...queued } = await store.enqueueOrClaimServerWorkspaceSync({
		id: newId.workspaceSync(),
		workspaceId: workspace.id,
		deliveryId,
		direction,
		requestedBy: null,
		claimOwner: "unused",
		createdAt: at(0),
		claimImmediately: false,
	});
	assert.ok(kind === "queued" && "sync" in queued);
	gateScope.run(hooks, () => coordinator.kickOutbox());
	return queued.sync.id;
}

// A failure reaches the room only after the sync has ended.
async function ended(
	{ store, until, quiet }: Gateway,
	id: WorkspaceSyncId,
	held = 0,
) {
	await until(async () => {
		const status = (await store.workspaceSync(id))?.status;
		return status === "completed" || status === "failed";
	});
	await quiet(held);
}

async function pulledWorkspace(gateway: Gateway) {
	const workspace = await addWorkspace(gateway);
	await ended(gateway, await askForSync(gateway, workspace, "pull"));
	assert.equal((await whatTheRoomSays(gateway, workspace)).error, null);
	return workspace;
}

async function whatTheRoomSays(
	{ rooms, deliveryId }: Gateway,
	{ agentId }: Workspace,
) {
	const said = await rooms.withRoom(deliveryId, async (room) =>
		workspaceOfMember(room.state(), agentId),
	);
	assert.ok(said);
	return { syncedAt: said.lastSyncedAt, error: said.lastSyncError };
}

const untold = { syncedAt: null, error: "An old error" };

test("a sync moves the files it was asked to, and the room hears how it went", async (t) => {
	const gateway = await openGateway(t, { role: "all" });
	const { store, deliveryId, pass, errors } = gateway;
	let seconds = 0;

	async function sync(
		direction: SyncDirection,
		makeWorkspace: () => Promise<Workspace>,
	) {
		const workspace = await makeWorkspace();
		const { id, agentId, root } = workspace;
		mkdirSync(join(root, "outbox"), { recursive: true });
		writeFileSync(join(root, "notes.txt"), "Mine");
		writeFileSync(join(root, "outbox", `${id}.md`), "Ready");
		await pass(1);
		seconds += 1;
		const before = await whatTheRoomSays(gateway, workspace);
		const syncId = await askForSync(gateway, workspace, direction);
		await ended(gateway, syncId);

		const after = await store.workspaceSync(syncId);
		const files = (await store.workspace(id))?.manifest ?? [];
		const published = (await store.latestRoomArtifacts(deliveryId)).filter(
			({ name }) => name === `${id}.md`,
		);
		assert.deepEqual(
			published.map(({ createdBy, runId }) => ({ createdBy, runId })),
			published.map(() => ({ createdBy: agentId, runId: null })),
		);
		const isFailure = after?.status === "failed";
		if (isFailure) assert.ok(after.errorText);
		assert.deepEqual(
			await whatTheRoomSays(gateway, workspace),
			isFailure
				? { ...before, error: after.errorText }
				: { syncedAt: at(seconds), error: null },
		);
		return [
			after?.status,
			existsSync(join(root, "remote.txt")) && "has the room's file",
			files.some(({ path }) => path === "notes.txt") && "gave its own",
			published.length > 0 && "published",
		]
			.filter(Boolean)
			.join(", ");
	}

	function pulled() {
		return pulledWorkspace(gateway);
	}
	function untouched() {
		return addWorkspace(gateway);
	}
	function broken() {
		return addWorkspace(gateway, { isFileLost: true });
	}
	const rows: Array<[SyncDirection, () => Promise<Workspace>, string]> = [
		["pull", untouched, "completed, has the room's file"],
		["pull", broken, "failed"],
		["push", pulled, "completed, has the room's file, gave its own, published"],
		// It does not know what it would overwrite.
		["push", untouched, "failed"],
		[
			"both",
			untouched,
			"completed, has the room's file, gave its own, published",
		],
		["both", broken, "failed"],
	];
	for (const [direction, workspace, outcome] of rows) {
		assert.deepEqual(
			[direction, workspace.name, await sync(direction, workspace)],
			[direction, workspace.name, outcome],
		);
	}
	assert.deepEqual(
		errors,
		rows
			.filter(([, , outcome]) => outcome === "failed")
			.map(() => "workspace.server_sync_failed"),
	);
});

test("a sync that another server took over is left to that server", async (t) => {
	const gateway = await openGateway(t, { role: "all" });
	const { store, until, quiet } = gateway;
	const told = { syncedAt: at(0), error: null };

	async function takeOver() {
		const [taken] = await store.claimPendingServerWorkspaceSyncs(
			"another",
			at(0),
			at(0),
		);
		assert.ok(taken);
	}
	async function takenOver(id: WorkspaceSyncId) {
		await until(
			async () => (await store.workspaceSync(id))?.claimOwner === "another",
		);
		await quiet();
	}
	const rows: Array<
		[string, SyncDirection, GateHooks, typeof told | typeof untold, boolean?]
	> = [
		[
			"before it begins",
			"pull",
			{ beforeStore: { renewServerWorkspaceSync: once(takeOver) } },
			untold,
		],
		[
			"before the files come",
			"pull",
			{ beforeStore: { workspace: once(takeOver) } },
			untold,
		],
		[
			"after the files came",
			"pull",
			{ beforeWithRoom: once(takeOver) },
			untold,
		],
		[
			"after the room heard of it",
			"pull",
			{ beforeStore: { completeServerWorkspaceSync: once(takeOver) } },
			told,
		],
		[
			"after it failed",
			"pull",
			{ beforeStore: { completeServerWorkspaceSync: once(takeOver) } },
			untold,
			true,
		],
	];
	for (const [name, direction, hooks, said, isFileLost] of rows) {
		const workspace = await addWorkspace(gateway, { isFileLost });
		const syncId = await askForSync(gateway, workspace, direction, hooks);
		await takenOver(syncId);
		const sync = await store.workspaceSync(syncId);
		assert.deepEqual(
			{
				name,
				status: sync?.status,
				owner: sync?.claimOwner,
				said: await whatTheRoomSays(gateway, workspace),
			},
			{ name, status: "running", owner: "another", said },
		);
	}

	const workspace = await pulledWorkspace(gateway);
	writeFileSync(join(workspace.root, "outbox", "report.md"), "Ready");
	const syncId = await askForSync(gateway, workspace, "push", {
		beforeWithRoom: once(takeOver),
	});
	await takenOver(syncId);
	assert.deepEqual(await store.latestRoomArtifacts(gateway.deliveryId), []);
	assert.equal((await store.workspace(workspace.id))?.remoteRevision, 1);
});

test("a sync goes back to the queue when its server stops, and the next one does it", async (t) => {
	const gateway = await openGateway(t, { role: "all" });
	const { store, coordinator, quiet, until } = gateway;
	const [begun, claimed] = [
		await addWorkspace(gateway),
		await addWorkspace(gateway),
	];
	const reading = createGate();
	const first = await askForSync(gateway, begun, "pull", {
		beforeStore: { workspace: reading.hook },
	});
	await reading.reached;
	await quiet(1);

	let stopped: Promise<void> | undefined;
	const second = await askForSync(gateway, claimed, "pull", {
		afterStore: {
			claimPendingServerWorkspaceSyncs: once(async () => {
				stopped = coordinator.shutdown();
			}),
		},
	});
	await until(() => stopped !== undefined);
	await quiet(1);
	reading.release();
	await stopped;
	for (const id of [first, second]) {
		const sync = await store.workspaceSync(id);
		assert.deepEqual(
			{
				status: sync?.status,
				owner: sync?.claimOwner,
				epoch: sync?.claimEpoch,
			},
			{ status: "pending", owner: null, epoch: 1 },
		);
	}
	assert.deepEqual(await whatTheRoomSays(gateway, begun), untold);

	await gateway.startAnother({ role: "worker" });
	for (const id of [first, second]) {
		await ended(gateway, id);
		assert.equal((await store.workspaceSync(id))?.status, "completed");
	}
});

test("a sync stays with its server while that works on it, and leaves a dead one", async (t) => {
	const gateway = await openGateway(t, { role: "all" });
	const { store, deliveryId, nodeId, pass, quiet } = gateway;
	async function progress(id: WorkspaceSyncId) {
		const sync = await store.workspaceSync(id);
		return [sync?.status, sync?.claimOwner];
	}
	async function claimLongAgo(seconds: number) {
		const { id: workspaceId } = await addWorkspace(gateway);
		const id = newId.workspaceSync();
		const { kind } = await store.enqueueOrClaimServerWorkspaceSync({
			id,
			workspaceId,
			deliveryId,
			direction: "pull",
			requestedBy: null,
			claimOwner: "a dead server",
			createdAt: at(-seconds),
			claimImmediately: true,
		});
		assert.equal(kind, "claimed");
		return id;
	}

	const reading = createGate();
	const long = await askForSync(gateway, await addWorkspace(gateway), "pull", {
		beforeStore: { workspace: reading.hook },
	});
	await reading.reached;
	await quiet(1);
	const [stale, recent] = [await claimLongAgo(30), await claimLongAgo(29)];
	const other = await gateway.startAnother({ role: "worker" });
	await ended(gateway, stale, 1);
	assert.deepEqual(await progress(stale), ["completed", other.nodeId]);
	assert.deepEqual(await progress(recent), ["running", "a dead server"]);

	for (let seconds = 0; seconds < 40; seconds += 5) {
		await pass(5, 1);
	}
	await ended(gateway, recent, 1);
	assert.equal((await progress(recent))[0], "completed");
	assert.deepEqual(await progress(long), ["running", nodeId]);
	reading.release();
	await ended(gateway, long);
	assert.deepEqual(await progress(long), ["completed", nodeId]);
	assert.deepEqual(gateway.errors, []);
});

test("a sync and the agent whose files it moves take turns", async (t) => {
	const leaves: Array<() => void> = [];
	t.after(() => {
		for (const leave of leaves) {
			leave();
		}
	});
	const gateway = await openGateway(t, {
		mocksTimeouts: true,
		// It does not care that it is stopped.
		serverRunner: () =>
			new Promise((resolve) => {
				leaves.push(() => resolve({ reply: "Done." }));
			}),
	});
	const { store, coordinator, deliveryId, until, quiet, pass, ending } =
		gateway;
	const workspace = await addWorkspace(gateway);
	const { agentId } = workspace;
	async function statusOf(id: WorkspaceSyncId) {
		await quiet();
		return (await store.workspaceSync(id))?.status;
	}
	async function queueRun() {
		return gateway.queueRun("server", { agentId });
	}

	for (const goes of [async () => leaves.at(-1)?.(), () => pass(2)]) {
		const works = leaves.length + 1;
		const runId = await queueRun();
		await until(() => leaves.length === works);
		const syncId = await askForSync(gateway, workspace, "pull");
		assert.equal(await statusOf(syncId), "pending");
		await coordinator.cancelRun(deliveryId, runId);
		assert.deepEqual(await ending(runId), ["run.started", "cancelled"]);
		assert.equal(await statusOf(syncId), "pending");
		await goes();
		await ended(gateway, syncId);
		assert.equal(await statusOf(syncId), "completed");
	}

	const reading = createGate();
	await askForSync(gateway, workspace, "pull", {
		beforeStore: { workspace: reading.hook },
	});
	await reading.reached;
	const works = leaves.length + 1;
	const waits = await queueRun();
	await quiet(1);
	assert.equal((await store.durableRun(waits))?.status, "queued");
	reading.release();
	await until(() => leaves.length === works);
	leaves.at(-1)?.();
	assert.deepEqual(await ending(waits), ["run.started", "succeeded"]);
});
