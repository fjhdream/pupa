import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { newId } from "../../../../packages/contract/src/ids.ts";
import {
	type CompleteWorkspaceSyncRequest,
	machinePaths,
} from "../../../../packages/contract/src/machine-api.ts";
import { workspaceOfMember } from "../../../../packages/contract/src/room.ts";
import {
	contractHeader,
	contractVersion,
} from "../../../../packages/contract/src/version.ts";
import {
	AddAgentResponse,
	paths,
} from "../../../../packages/contract/src/web-api.ts";
import { createGate } from "../../gateway-testing.ts";
import {
	createDelivery,
	createMachine,
	json,
	openReadyMachine,
	setUpAdmin,
	startPupa,
} from "../../testing.ts";
import { sha256OfBytes } from "../images/index.ts";

const remote = new TextEncoder().encode("From the room");
const sha256 = sha256OfBytes(remote);

// An agent whose workspace syncs by itself, and one file for it in the room.
async function openWorkspace(t: TestContext, hostKind: "server" | "machine") {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const { store, rooms, objectStore } = pupa;
	const ana = await setUpAdmin(pupa.app);
	const { id: deliveryId } = await createDelivery(ana.client);
	const { machine, token } = await createMachine(ana.client);
	const leave = await openReadyMachine(pupa.app, token);
	const added = await ana.client.post(paths.agents(deliveryId), {
		handle: "sync-bot",
		displayName: "Sync Bot",
		runner: "claude-code",
		model: "claude-sonnet-5-5",
		host:
			hostKind === "server"
				? { kind: "server" }
				: {
						kind: "machine",
						machineId: machine.id,
						acceptsRoomCommands: true,
					},
		workspace: { backing: { kind: "remote-desk" }, syncMode: "auto" },
	});
	assert.equal(added.status, 201);
	await leave();
	const { memberId } = AddAgentResponse.parse(await json(added));
	const workspace = await store.workspaceByMember(deliveryId, memberId);
	assert.ok(workspace);
	const { id } = workspace;

	async function commitFile(expectedRevision: number) {
		const mediaType = "text/plain";
		await objectStore.putObject(
			objectStore.workspaceBlobKey(id, sha256),
			remote,
			mediaType,
		);
		const { ok } = await store.commitWorkspaceManifest({
			id,
			expectedRevision,
			files: [
				{ path: "remote.txt", bytes: remote.byteLength, sha256, mediaType },
			],
			syncedAt: new Date().toISOString(),
		});
		assert.ok(ok);
	}

	async function choosePolicy(syncMode: "auto" | "manual") {
		const changed = await ana.client.post(
			paths.updateWorkspacePolicy(deliveryId, id),
			{ syncMode },
		);
		assert.equal(changed.status, 200);
	}

	async function shown() {
		const said = await rooms.withRoom(deliveryId, async (room) =>
			workspaceOfMember(room.state(), memberId),
		);
		assert.ok(said);
		const { syncMode, lastSyncError, remoteRevision } = said;
		return { syncMode, lastSyncError, remoteRevision };
	}

	async function claimForMachine() {
		const syncId = newId.workspaceSync();
		await store.enqueueWorkspaceSync({
			id: syncId,
			workspaceId: id,
			deliveryId,
			machineId: machine.id,
			direction: "push",
			requestedBy: null,
			createdAt: new Date().toISOString(),
		});
		await store.claimPendingWorkspaceSyncs(
			machine.id,
			new Date().toISOString(),
		);
		return syncId;
	}

	function report(
		syncId: Awaited<ReturnType<typeof claimForMachine>>,
		result: CompleteWorkspaceSyncRequest,
	) {
		return pupa.app.request(machinePaths.completeWorkspaceSync(syncId), {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				[contractHeader]: String(contractVersion.machine),
				"content-type": "application/json",
			},
			body: JSON.stringify(result),
		});
	}

	return {
		pupa,
		sync: (direction: "pull") =>
			ana.client.post(paths.syncWorkspace(deliveryId, id), { direction }),
		commitFile,
		choosePolicy,
		shown,
		claimForMachine,
		report,
	};
}

test("a pull that a member waits for leaves the policy that they chose meanwhile", async (t) => {
	const { pupa, sync, commitFile, choosePolicy, shown } = await openWorkspace(
		t,
		"server",
	);
	await commitFile(0);
	const { objectStore } = pupa;
	const read = objectStore.readObject;
	t.mock.method(
		objectStore,
		"readObject",
		async (...args: Parameters<typeof read>) => {
			await choosePolicy("manual");
			return read(...args);
		},
	);
	assert.equal((await sync("pull")).status, 200);
	assert.deepEqual(await shown(), {
		syncMode: "manual",
		lastSyncError: null,
		remoteRevision: 1,
	});
});

test("a machine's result tells the room of the workspace as it is by then", async (t) => {
	const { pupa, commitFile, choosePolicy, shown, claimForMachine, report } =
		await openWorkspace(t, "machine");
	const { store } = pupa;
	const rows: Array<["auto" | "manual", CompleteWorkspaceSyncRequest]> = [
		["manual", { ok: true, remoteRevision: 0 }],
		["auto", { ok: false, error: "The disk is full." }],
	];
	await commitFile(0);
	for (const [syncMode, result] of rows) {
		const syncId = await claimForMachine();
		const read = store.workspace;
		const reading = createGate();
		const reads = t.mock.method(
			store,
			"workspace",
			async (...args: Parameters<typeof read>) => {
				const row = await read(...args);
				await reading.hook();
				return row;
			},
		);
		const answer = report(syncId, result);
		await reading.reached;
		// The policy may have to wait until the room has heard the result.
		const chosen = choosePolicy(syncMode);
		await Promise.race([
			chosen,
			new Promise((resolve) => setTimeout(resolve, 1_000)),
		]);
		reading.release();
		assert.equal((await answer).status, 204);
		await chosen;
		reads.mock.restore();
		const { lastSyncError, ...rest } = await shown();
		assert.deepEqual(
			{ ...rest, hasError: lastSyncError !== null },
			{ syncMode, remoteRevision: 1, hasError: !result.ok },
		);
	}
});

test("a machine may send a result again when the room did not hear it", async (t) => {
	const { pupa, shown, claimForMachine, report } = await openWorkspace(
		t,
		"machine",
	);
	const { store } = pupa;
	const syncId = await claimForMachine();
	const failing = t.mock.method(store, "appendRoomEvents", async () => {
		throw new Error("The database is away.");
	});
	const failed = { ok: false as const, error: "The disk is full." };
	assert.equal((await report(syncId, failed)).status, 500);
	assert.ok(failing.mock.callCount() > 0);
	assert.equal((await shown()).lastSyncError, null);

	failing.mock.restore();
	assert.equal((await report(syncId, failed)).status, 204);
	assert.match((await shown()).lastSyncError ?? "", /The disk is full/);
	assert.equal((await store.workspaceSync(syncId))?.status, "failed");
	assert.equal((await report(syncId, failed)).status, 404);
});
