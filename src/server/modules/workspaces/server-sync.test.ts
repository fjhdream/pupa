import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { newId } from "../../../../packages/contract/src/ids.ts";
import { workspaceOfMember } from "../../../../packages/contract/src/room.ts";
import type { SyncDirection } from "../../../../packages/contract/src/workspaces.ts";
import {
	createGate,
	type Gateway,
	openGateway,
} from "../../gateway-testing.ts";
import { at } from "../../run-queue-testing.ts";
import type { WorkspaceSyncRecord } from "../../store.ts";
import { sha256OfBytes } from "../images/index.ts";
import type { Rooms } from "../rooms/index.ts";
import { runClaimedServerSync, type ServerSyncHost } from "./server-sync.ts";
import { serverWorkspaceRoot } from "./server-workspace.ts";
import { workspaceUpdatedEvent } from "./sync-errors.ts";
import { ServerWorkspaceNotFoundError } from "./workspace-errors.ts";

const remote = new TextEncoder().encode("From the room");
const sha256 = sha256OfBytes(remote);

type Room = Parameters<Parameters<Rooms["withRoom"]>[1]>[0];

// A workspace with one file in the room, which shows an old error, and a server
// that may sync it.
async function openWorkspace(
	t: TestContext,
	{ isFileLost = false }: { isFileLost?: boolean } = {},
) {
	const gateway = await openGateway(t);
	const { store, rooms, objectStore, dataDir, deliveryId } = gateway;
	const [id, agentId] = [newId.workspace(), newId.member()];
	const workspace = await store.insertWorkspace({
		id,
		deliveryId,
		memberId: agentId,
		hostKind: "server",
		machineId: null,
		backing: { kind: "remote-desk" },
		syncMode: "auto",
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
	if (!isFileLost) {
		await objectStore.putObject(
			objectStore.workspaceBlobKey(id, sha256),
			remote,
			mediaType,
		);
	}
	await rooms.withRoom(deliveryId, (room) =>
		room.append([
			workspaceUpdatedEvent(workspace, { lastSyncError: "An old error" }),
		]),
	);

	const host: ServerSyncHost = {
		store,
		rooms,
		objectStore,
		dataDir,
		renewEveryMs: 5_000,
		now: () => Date.parse(at(1)),
	};

	async function claim(direction: SyncDirection): Promise<WorkspaceSyncRecord> {
		const claimed = await store.enqueueOrClaimServerWorkspaceSync({
			id: newId.workspaceSync(),
			workspaceId: id,
			deliveryId,
			direction,
			requestedBy: null,
			claimOwner: "this server",
			createdAt: at(0),
			claimImmediately: true,
		});
		assert.ok(claimed.kind === "claimed");
		return claimed.sync;
	}

	async function run(
		direction: SyncDirection,
		{
			controller = new AbortController(),
			...changes
		}: Partial<ServerSyncHost> & {
			controller?: AbortController;
		} = {},
	) {
		const sync = await claim(direction);
		const { kind, ...outcome } = await runClaimedServerSync(
			{ ...host, ...changes },
			sync,
			controller,
		);
		return {
			kind,
			error: "error" in outcome ? outcome.error : undefined,
			sync: await store.workspaceSync(sync.id),
		};
	}

	// What a member's change of the policy does.
	async function chooseManual() {
		await rooms.withRoom(deliveryId, (room) =>
			room.transaction(async () => {
				const updated = await store.updateWorkspacePolicy({
					id,
					syncMode: "manual",
					updatedAt: at(0),
				});
				assert.ok(updated);
				await room.append([workspaceUpdatedEvent(updated, {})]);
			}),
		);
	}

	async function takeOver(second = 1) {
		const [taken] = await store.claimPendingServerWorkspaceSyncs(
			"another server",
			at(second),
			at(second),
		);
		assert.ok(taken);
	}

	async function shown() {
		const said = await rooms.withRoom(deliveryId, async (room) =>
			workspaceOfMember(room.state(), agentId),
		);
		assert.ok(said);
		const { syncMode, lastSyncError, lastSyncedAt } = said;
		return { syncMode, lastSyncError, lastSyncedAt };
	}

	return {
		gateway,
		host,
		root: serverWorkspaceRoot(dataDir, id),
		claim,
		run,
		chooseManual,
		takeOver,
		shown,
	};
}

// Does something at the moment when the files are on their way.
function whileReading(
	t: TestContext,
	{ objectStore }: Gateway,
	action: () => Promise<unknown>,
) {
	const read = objectStore.readObject;
	t.mock.method(
		objectStore,
		"readObject",
		async (...args: Parameters<typeof read>) => {
			await action();
			return read(...args);
		},
	);
}

const untold = {
	syncMode: "auto",
	lastSyncError: "An old error",
	lastSyncedAt: null,
};

test("a pull that ends leaves the policy that a member chose meanwhile", async (t) => {
	const { gateway, run, chooseManual, shown } = await openWorkspace(t);
	whileReading(t, gateway, chooseManual);
	const { kind, sync } = await run("pull");
	assert.deepEqual([kind, sync?.status], ["done", "completed"]);
	assert.deepEqual(await shown(), {
		syncMode: "manual",
		lastSyncError: null,
		lastSyncedAt: at(1),
	});
});

test("a pull that fails leaves the policy that a member chose meanwhile", async (t) => {
	const { gateway, run, chooseManual, shown } = await openWorkspace(t, {
		isFileLost: true,
	});
	whileReading(t, gateway, chooseManual);
	const { kind, sync } = await run("both");
	assert.deepEqual([kind, sync?.status], ["failed", "failed"]);
	assert.ok(sync?.errorText);
	assert.deepEqual(await shown(), {
		syncMode: "manual",
		lastSyncError: sync.errorText,
		lastSyncedAt: null,
	});
});

for (const isFileLost of [false, true]) {
	const result = isFileLost ? "failure" : "success";
	test(`a ${result} that the room could not hear leaves the sync to be done again`, async (t) => {
		const { host, run, shown } = await openWorkspace(t, { isFileLost });
		// Every event is lost, and what the transaction did before goes with it.
		const rooms: ServerSyncHost["rooms"] = {
			withRoom: (deliveryId, work) =>
				host.rooms.withRoom(deliveryId, (room) =>
					work(
						new Proxy<Room>(room, {
							get: (target, key) =>
								key === "append"
									? async () => {
											throw new Error("The database is away.");
										}
									: Reflect.get(target, key),
						}),
					),
				),
		};
		const { kind, sync } = await run("pull", { rooms });
		assert.deepEqual(
			[kind, sync?.status, sync?.claimOwner],
			["failed", "running", "this server"],
		);
		assert.deepEqual(await shown(), untold);
	});
}

test("a sync that another server took over is left to that server", async (t) => {
	const { gateway, run, takeOver, shown } = await openWorkspace(t);
	whileReading(t, gateway, takeOver);
	const { kind, sync } = await run("pull");
	assert.deepEqual(
		[kind, sync?.status, sync?.claimOwner],
		["lost", "running", "another server"],
	);
	assert.deepEqual(await shown(), untold);
});

test("a sync that was stopped is left for the caller to release", async (t) => {
	const { gateway, run, shown } = await openWorkspace(t);
	const controller = new AbortController();
	whileReading(t, gateway, async () => controller.abort());
	const { kind, sync } = await run("pull", { controller });
	assert.deepEqual(
		[kind, sync?.status, sync?.claimOwner],
		["lost", "running", "this server"],
	);
	assert.deepEqual(await shown(), untold);
});

test("a sync keeps its claim while it works, and stops once the claim is gone", async (t) => {
	const { gateway, host, claim, takeOver } = await openWorkspace(t);
	const { store, until } = gateway;
	const controller = new AbortController();
	const reading = createGate();
	whileReading(t, gateway, reading.hook);
	let seconds = 1;
	const sync = await claim("pull");
	const outcome = runClaimedServerSync(
		{ ...host, now: () => Date.parse(at(seconds)) },
		sync,
		controller,
	);
	await reading.reached;

	seconds = 6;
	t.mock.timers.tick(host.renewEveryMs);
	await until(
		async () => (await store.workspaceSync(sync.id))?.updatedAt === at(6),
	);
	assert.equal(controller.signal.aborted, false);

	await takeOver(6);
	t.mock.timers.tick(host.renewEveryMs);
	await until(() => controller.signal.aborted);
	reading.release();
	assert.deepEqual(await outcome, { kind: "lost" });
});

test("a push that has nothing to send clears the error that the room shows", async (t) => {
	const { root, run, shown } = await openWorkspace(t);
	mkdirSync(join(root, ".git"), { recursive: true });
	writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main");
	const { kind, sync } = await run("push");
	assert.deepEqual([kind, sync?.status], ["done", "completed"]);
	assert.equal((await shown()).lastSyncError, null);
});

test("a sync of a workspace that is gone fails", async (t) => {
	const { host, run } = await openWorkspace(t);
	const { kind, error, sync } = await run("pull", {
		store: { ...host.store, workspace: async () => undefined },
	});
	assert.equal(kind, "failed");
	assert.ok(error instanceof ServerWorkspaceNotFoundError);
	assert.equal(sync?.status, "failed");
});
