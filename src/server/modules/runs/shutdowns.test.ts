import assert from "node:assert/strict";
import { test } from "node:test";
import { newId, type RunId } from "../../../../packages/contract/src/ids.ts";
import {
	gateScope,
	interrupted,
	machineName,
	once,
	openGateway,
	running,
	type Scene,
	whereabouts,
} from "../../gateway-testing.ts";
import { at } from "../../run-queue-testing.ts";

const idle: Scene = { ...running, status: "finished" };
const nothing = {
	replaced: false,
	jobs: [],
	abortRunIds: [],
	syncTasks: [],
};

test("a server that stops during a sweep leaves the other runs to the next one", async (t) => {
	const late: Array<Partial<Scene>> = [
		{ lease: 0, seen: -10 },
		{ lease: 0, host: "server" },
		{ lease: 0, cancelled: true },
		{ status: "waiting", lease: null, grace: 0 },
		{ status: "settling", lease: null, grace: 0 },
		{ status: "waiting", lease: null, grace: 5, cancelled: true },
	];
	const { stage, startAnother, storyOf } = await openGateway(t);
	for (const scene of late) {
		const pair = [
			await stage({ ...running, ...scene }),
			await stage({ ...running, ...scene }),
		];
		async function endings() {
			const stories = pair.map(({ runId }) => storyOf(runId));
			return (await Promise.all(stories)).map((story) =>
				story.some((line) => /^(failed|cancelled)/.test(line)),
			);
		}
		const { coordinator } = await startAnother();
		let stopped: Promise<void> | undefined;
		await interrupted(
			"in the room",
			async () => {
				stopped = coordinator.shutdown();
			},
			() => coordinator.reconcileOnce(),
		);
		await stopped;
		assert.deepEqual(
			{ scene, ended: (await endings()).sort() },
			{
				scene,
				ended: [false, true],
			},
		);
		await (await startAnother()).coordinator.reconcileOnce();
		assert.deepEqual(await endings(), [true, true]);
	}
});

test("a server that stops takes nothing new, so the next one need not wait for it", async (t) => {
	const gateway = await openGateway(t);
	const { store, queueRun, storyOf } = gateway;
	const { coordinator } = await gateway.startAnother();
	const { machineId, sessions } = await gateway.stage(idle);
	const first = await queueRun(machineId, { isDelivered: false });
	let second: RunId | undefined;
	let stopped: Promise<void> | undefined;
	await gateScope.run(
		{
			beforeStore: {
				insertDurableRun: once(async () => {
					second = await queueRun(machineId, { isDelivered: false });
					stopped = coordinator.shutdown();
				}),
			},
		},
		() => coordinator.drainOutboxOnce(),
	);
	await stopped;
	assert.ok(second);
	assert.equal((await store.durableRun(first))?.status, "queued");
	assert.equal(await store.durableRun(second), undefined);

	const pull = { connectionId: sessions.first, freeSlots: 1, waitMs: 60_000 };
	const closing = AbortSignal.abort();
	for (const answer of [
		await coordinator.pullMachineJobs(machineId, machineName, pull),
		await gateway.coordinator.pullMachineJobs(machineId, machineName, pull, {
			serverClosing: closing,
		}),
	]) {
		assert.deepEqual(answer, nothing);
	}
	assert.deepEqual(await storyOf(first), []);

	await gateway.coordinator.drainOutboxOnce();
	assert.equal((await store.durableRun(second))?.status, "queued");
});

test("a job that a closing server has marked as sent still goes out", async (t) => {
	const gateway = await openGateway(t);
	const { machineId, sessions } = await gateway.stage(idle);
	const { coordinator } = await gateway.startAnother();
	const closing = new AbortController();
	const answer = interrupted(
		"markMachineRunsDispatched",
		async () => closing.abort(),
		() =>
			coordinator.pullMachineJobs(
				machineId,
				machineName,
				{ connectionId: sessions.first, freeSlots: 1, waitMs: 60_000 },
				{ serverClosing: closing.signal },
			),
	);
	await gateway.quiet();
	const runId = await gateway.queueRun(machineId, { isDelivered: false });
	coordinator.kickOutbox();
	assert.deepEqual(
		(await answer)?.jobs.map((job) => job.runId),
		[runId],
	);
});

test("a pull that waits while its server closes gets nothing and loses nothing", async (t) => {
	const gateway = await openGateway(t);
	const { store, deliveryId, quiet } = gateway;
	const { machineId, sessions, changes } = await gateway.stage(running);
	const connectionId = sessions.first;
	async function addSync() {
		const { id: workspaceId } = await store.insertWorkspace({
			id: newId.workspace(),
			deliveryId,
			memberId: newId.member(),
			hostKind: "machine",
			machineId,
			backing: { kind: "remote-desk" },
			syncMode: "manual",
			createdAt: at(-50),
			updatedAt: at(-50),
		});
		const id = newId.workspaceSync();
		await store.enqueueWorkspaceSync({
			id,
			workspaceId,
			deliveryId,
			machineId,
			direction: "pull",
			requestedBy: null,
			createdAt: at(-50),
		});
		return id;
	}

	for (const closes of ["while it waits", "as it finds a sync"] as const) {
		const { coordinator } = await gateway.startAnother();
		const closing = new AbortController();
		const answer = interrupted(
			"latestRoomArtifacts",
			async () => closing.abort(),
			() =>
				coordinator.pullMachineJobs(
					machineId,
					machineName,
					{ connectionId, freeSlots: 1, waitMs: 60_000 },
					{ serverClosing: closing.signal },
				),
		);
		await quiet();
		if (closes === "while it waits") {
			closing.abort();
			assert.deepEqual(await answer, nothing);
			continue;
		}
		const syncId = await addSync();
		coordinator.kickOutbox();
		assert.deepEqual(await answer, nothing);
		assert.equal((await store.workspaceSync(syncId))?.status, "pending");
	}
	assert.equal(await whereabouts(gateway, machineId), "connected");
	assert.deepEqual(await changes(), { run: {}, story: [] });
});
