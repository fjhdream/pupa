import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "../../../../packages/contract/src/ids.ts";
import {
	MachinePullResponse,
	machinePaths,
} from "../../../../packages/contract/src/machine-api.ts";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import {
	contractHeader,
	contractVersion,
} from "../../../../packages/contract/src/version.ts";
import {
	paths,
	WorkspaceSyncResponse,
} from "../../../../packages/contract/src/web-api.ts";
import {
	addAgent,
	createDelivery,
	createMachine,
	json,
	readEvents,
	setUpAdmin,
	startPupa,
} from "../../testing.ts";

test("machine completeWorkspaceSync failure appends lastSyncError and subsequent success clears it", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, { title: "Sync Error" });
	const created = await createMachine(ana.client, "sync-err-mac");
	const connectionId = newId.machineConnection();
	const headers = {
		[contractHeader]: contractVersion.machine,
		authorization: `Bearer ${created.token}`,
		"content-type": "application/json",
	};
	function postMachine(path: string, body: unknown) {
		return pupa.app.request(path, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
		});
	}
	const hb = await postMachine(machinePaths.heartbeat, {
		connectionId,
		register: true,
		contractVersion: contractVersion.machine,
		programs: readyReport(),
		runs: [],
	});
	assert.equal(hb.status, 200);
	const memberId = await addAgent(ana.client, delivery.id, "sync-agent", {
		kind: "machine",
		machineId: created.machine.id,
		acceptsRoomCommands: true,
	});
	const wsId = await pupa.rooms.withRoom(
		delivery.id,
		async (r) =>
			[...r.state().workspaces.values()].find((w) => w.memberId === memberId)
				?.id,
	);
	assert.ok(wsId);
	const targetWsId = wsId;
	async function completeSync(completion: unknown) {
		const queued = await ana.client.post(
			paths.syncWorkspace(delivery.id, targetWsId),
			{ direction: "both" },
		);
		const { syncId } = WorkspaceSyncResponse.parse(await json(queued));
		const pull = await postMachine(machinePaths.pull, {
			connectionId,
			freeSlots: 0,
			waitMs: 5_000,
		});
		assert.equal(
			MachinePullResponse.parse(await json(pull)).syncTasks[0]?.syncId,
			syncId,
		);
		const done = await postMachine(
			machinePaths.completeWorkspaceSync(syncId),
			completion,
		);
		assert.equal(done.status, 204);
		return pupa.rooms.withRoom(delivery.id, async (r) =>
			r.state().workspaces.get(targetWsId),
		);
	}

	const failedWs = await completeSync({ ok: false, error: "  磁盘空间不足  " });
	assert.equal(failedWs?.lastSyncError, "磁盘空间不足");
	assert.equal(failedWs?.lastSyncedAt, null);
	const okWs = await completeSync({ ok: true, remoteRevision: 0 });
	assert.equal(okWs?.lastSyncError, null);
	assert.notEqual(okWs?.lastSyncedAt, null);
	const updates = (
		await readEvents(ana.client, delivery.id, (list) =>
			list.some(
				(e) => e.kind === "workspace.updated" && e.lastSyncedAt != null,
			),
		)
	).filter((e) => e.kind === "workspace.updated");
	assert.equal(updates.at(-2)?.lastSyncError, "磁盘空间不足");
	assert.equal(updates.at(-1)?.lastSyncError, null);
});
