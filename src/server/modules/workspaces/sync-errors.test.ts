import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "../../../../packages/contract/src/ids.ts";
import {
	MachinePullResponse,
	machineConnectionHeader,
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
import type { AgentRunner } from "../../../runtime/runner.ts";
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
		[machineConnectionHeader]: connectionId,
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

test("machine run started in manual mode and switched to auto mid-run preserves lastSyncError until an actual synced run succeeds", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, { title: "Mid-Run Mode" });
	const created = await createMachine(ana.client, "mid-run-mac");
	const connectionId = newId.machineConnection();
	const headers = {
		[contractHeader]: contractVersion.machine,
		[machineConnectionHeader]: connectionId,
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
	assert.equal(
		(
			await postMachine(machinePaths.heartbeat, {
				connectionId,
				register: true,
				contractVersion: contractVersion.machine,
				programs: readyReport(),
				runs: [],
			})
		).status,
		200,
	);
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

	assert.equal(
		(
			await ana.client.post(
				paths.updateWorkspacePolicy(delivery.id, targetWsId),
				{ syncMode: "manual" },
			)
		).status,
		200,
	);

	const queuedSync = await ana.client.post(
		paths.syncWorkspace(delivery.id, targetWsId),
		{ direction: "pull" },
	);
	const { syncId } = WorkspaceSyncResponse.parse(await json(queuedSync));
	const syncPull = await postMachine(machinePaths.pull, {
		connectionId,
		freeSlots: 0,
		waitMs: 5_000,
	});
	assert.equal(
		MachinePullResponse.parse(await json(syncPull)).syncTasks[0]?.syncId,
		syncId,
	);
	assert.equal(
		(
			await postMachine(machinePaths.completeWorkspaceSync(syncId), {
				ok: false,
				error: "远程清单版本冲突",
			})
		).status,
		204,
	);

	assert.equal(
		(
			await ana.client.post(paths.messages(delivery.id), {
				body: "@sync-agent first",
			})
		).status,
		201,
	);
	const job1Pull = MachinePullResponse.parse(
		await json(
			await postMachine(machinePaths.pull, {
				connectionId,
				freeSlots: 1,
				waitMs: 5_000,
			}),
		),
	);
	const job1 = job1Pull.jobs[0];
	assert.ok(job1);
	assert.equal(job1.workspace.pullBeforeRun, false);
	assert.equal(job1.workspace.pushAfterRun, false);

	assert.equal(
		(
			await ana.client.post(
				paths.updateWorkspacePolicy(delivery.id, targetWsId),
				{ syncMode: "auto" },
			)
		).status,
		200,
	);

	assert.equal(
		(
			await postMachine(machinePaths.result(job1.runId), {
				epoch: job1.epoch,
				kind: "replied",
				reply: "finished without sync",
			})
		).status,
		204,
	);
	const afterManualRun = await pupa.rooms.withRoom(delivery.id, async (r) =>
		r.state().workspaces.get(targetWsId),
	);
	assert.equal(afterManualRun?.syncMode, "auto");
	assert.equal(afterManualRun?.lastSyncError, "远程清单版本冲突");

	assert.equal(
		(
			await ana.client.post(paths.messages(delivery.id), {
				body: "@sync-agent skip-push",
			})
		).status,
		201,
	);
	const job2Pull = MachinePullResponse.parse(
		await json(
			await postMachine(machinePaths.pull, {
				connectionId,
				freeSlots: 1,
				waitMs: 5_000,
			}),
		),
	);
	const job2 = job2Pull.jobs[0];
	assert.ok(job2);
	assert.equal(job2.workspace.pullBeforeRun, true);
	assert.equal(job2.workspace.pushAfterRun, true);
	assert.equal(
		(
			await postMachine(machinePaths.result(job2.runId), {
				epoch: job2.epoch,
				kind: "replied",
				reply: 'done\n```pupa-sync\n{"pushDesk":false}\n```',
			})
		).status,
		204,
	);
	const afterPartialSync = await pupa.rooms.withRoom(delivery.id, async (r) =>
		r.state().workspaces.get(targetWsId),
	);
	assert.equal(afterPartialSync?.lastSyncError, "远程清单版本冲突");

	assert.equal(
		(
			await ana.client.post(paths.messages(delivery.id), {
				body: "@sync-agent full-auto",
			})
		).status,
		201,
	);
	const job3Pull = MachinePullResponse.parse(
		await json(
			await postMachine(machinePaths.pull, {
				connectionId,
				freeSlots: 1,
				waitMs: 5_000,
			}),
		),
	);
	const job3 = job3Pull.jobs[0];
	assert.ok(job3);
	assert.equal(job3.workspace.pullBeforeRun, true);
	assert.equal(job3.workspace.pushAfterRun, true);
	assert.equal(
		(
			await postMachine(machinePaths.result(job3.runId), {
				epoch: job3.epoch,
				kind: "replied",
				reply: "fully synced",
			})
		).status,
		204,
	);
	const afterAutoRun = await pupa.rooms.withRoom(delivery.id, async (r) =>
		r.state().workspaces.get(targetWsId),
	);
	assert.equal(afterAutoRun?.lastSyncError, null);
});

test("server run started in manual mode and switched to auto mid-run preserves lastSyncError until a synced run completes", async (t) => {
	let turn = 0;
	const firstEntered = Promise.withResolvers<void>();
	const releaseFirst = Promise.withResolvers<void>();
	const runner: AgentRunner = async () => {
		turn += 1;
		if (turn === 1) {
			firstEntered.resolve();
			await releaseFirst.promise;
			return { reply: "manual turn done" };
		}
		return { reply: "auto turn done" };
	};
	const pupa = await startPupa({ runner });
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, {
		title: "Server Mid-Run Mode",
	});
	const memberId = await addAgent(ana.client, delivery.id, "server-agent", {
		kind: "server",
	});
	const wsId = await pupa.rooms.withRoom(
		delivery.id,
		async (r) =>
			[...r.state().workspaces.values()].find((w) => w.memberId === memberId)
				?.id,
	);
	assert.ok(wsId);
	const targetWsId = wsId;

	assert.equal(
		(
			await ana.client.post(
				paths.updateWorkspacePolicy(delivery.id, targetWsId),
				{ syncMode: "manual" },
			)
		).status,
		200,
	);
	await pupa.rooms.withRoom(delivery.id, (r) =>
		r.append([
			{
				kind: "workspace.updated",
				workspaceId: targetWsId,
				memberId,
				syncMode: "manual",
				remoteRevision: 0,
				lastSyncError: "工作区同步失败：历史同步异常",
			},
		]),
	);

	assert.equal(
		(
			await ana.client.post(paths.messages(delivery.id), {
				body: "@server-agent first",
			})
		).status,
		201,
	);
	await firstEntered.promise;
	assert.equal(
		(
			await ana.client.post(
				paths.updateWorkspacePolicy(delivery.id, targetWsId),
				{ syncMode: "auto" },
			)
		).status,
		200,
	);
	releaseFirst.resolve();

	await readEvents(
		ana.client,
		delivery.id,
		(list) => list.filter((e) => e.kind === "run.finished").length === 1,
	);
	const afterManualServerRun = await pupa.rooms.withRoom(
		delivery.id,
		async (r) => r.state().workspaces.get(targetWsId),
	);
	assert.equal(afterManualServerRun?.syncMode, "auto");
	assert.equal(
		afterManualServerRun?.lastSyncError,
		"工作区同步失败：历史同步异常",
	);

	assert.equal(
		(
			await ana.client.post(paths.messages(delivery.id), {
				body: "@server-agent second",
			})
		).status,
		201,
	);
	await readEvents(
		ana.client,
		delivery.id,
		(list) => list.filter((e) => e.kind === "run.finished").length === 2,
	);
	const afterAutoServerRun = await pupa.rooms.withRoom(delivery.id, async (r) =>
		r.state().workspaces.get(targetWsId),
	);
	assert.equal(afterAutoServerRun?.lastSyncError, null);
});
