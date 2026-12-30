import assert from "node:assert/strict";
import { test } from "node:test";
import { newId, type RunId } from "../../../../packages/contract/src/ids.ts";
import {
	createGate,
	type Gateway,
	gateScope,
	interrupted,
	machineName,
	openGateway,
	running,
	type Scene,
	type Staged,
} from "../../gateway-testing.ts";
import { at } from "../../run-queue-testing.ts";

const idle: Scene = { ...running, status: "finished" };
// A pull claimed it, but the machine never got it.
const unsent: Scene = {
	...running,
	status: "waiting",
	dispatched: false,
	rerun: true,
	lease: null,
	grace: 10,
};

async function breaks() {
	throw new Error("The database is gone.");
}

function pull(
	{ coordinator }: Pick<Gateway, "coordinator">,
	{ machineId, sessions }: Pick<Staged, "machineId" | "sessions">,
	freeSlots: number,
) {
	return coordinator.pullMachineJobs(machineId, machineName, {
		connectionId: sessions.first,
		freeSlots,
		waitMs: 0,
	});
}

async function pulledRuns(...args: Parameters<typeof pull>) {
	return ((await pull(...args))?.jobs ?? []).map(({ runId }) => runId);
}

async function addSync(
	{ store, deliveryId }: Gateway,
	{ machineId }: Staged,
): Promise<() => Promise<string | undefined>> {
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
	return async () => (await store.workspaceSync(id))?.status;
}

test("a run that cannot be queued does not hold up the ones behind it", async (t) => {
	const gateway = await openGateway(t);
	const { store, coordinator, queueRun, errors, pass } = gateway;
	const { machineId } = await gateway.stage(idle);
	const first = await queueRun(machineId, { isDelivered: false });
	const second = await queueRun(machineId, { isDelivered: false });
	async function statuses() {
		const rows = [
			await store.durableRun(first),
			await store.durableRun(second),
		];
		return rows.map((row) => row?.status);
	}
	await interrupted("insertDurableRun", breaks, () =>
		coordinator.drainOutboxOnce(),
	);
	assert.deepEqual(await statuses(), [undefined, "queued"]);
	assert.deepEqual(errors, ["coordinator.outbox_item_failed"]);
	// The claim on what failed ends after ten seconds.
	await store.touchMachine(machineId, at(11));
	await pass(11);
	await coordinator.drainOutboxOnce();
	assert.deepEqual(await statuses(), ["queued", "queued"]);
});

test("a run that cannot be ended does not hold up the rest of a sweep", async (t) => {
	const { stage, coordinator, storyOf, errors } = await openGateway(t);
	const late: Scene = { ...running, lease: 0, seen: -10 };
	const runs = [await stage(late), await stage(late), await stage(late)];
	async function ended() {
		const stories = await Promise.all(runs.map(({ runId }) => storyOf(runId)));
		return stories.filter((story) =>
			story.includes("failed: machine-disconnected"),
		).length;
	}
	await interrupted("settleDurableRun", breaks, () =>
		coordinator.reconcileOnce(),
	);
	assert.equal(await ended(), 2);
	assert.deepEqual(errors, ["coordinator.sweep_run_failed"]);
	await coordinator.reconcileOnce();
	assert.equal(await ended(), 3);
});

test("a job that cannot be prepared does not take the others with it", async (t) => {
	const gateway = await openGateway(t);
	const { store, queueRun, errors } = gateway;
	const staged = await gateway.stage(idle);
	const first = await queueRun(staged.machineId);
	const second = await queueRun(staged.machineId);
	let starts = 0;
	const jobs = await gateScope.run(
		{
			beforeStore: {
				updateDurableRunStart: async () => {
					starts += 1;
					if (starts === 2) await breaks();
				},
			},
		},
		() => pulledRuns(gateway, staged, 2),
	);
	assert.deepEqual(jobs, [first]);
	assert.deepEqual(errors, ["machine.job_failed"]);
	assert.equal((await store.durableRun(second))?.status, "queued");
	assert.deepEqual(await pulledRuns(gateway, staged, 1), [second]);
});

test("a run that cannot start over does not take the others with it", async (t) => {
	const gateway = await openGateway(t);
	const { store, errors } = gateway;
	const staged = await gateway.stage(unsent);
	const other = await gateway.queueRun(staged.machineId);
	const jobs = await interrupted("renewDurableRunLease", breaks, () =>
		pulledRuns(gateway, staged, 2),
	);
	assert.deepEqual(jobs, [other]);
	assert.deepEqual(errors, ["machine.job_failed"]);
	const run = await store.durableRun(staged.runId);
	assert.deepEqual([run?.status, run?.fullRestarts], ["waiting", 0]);
	assert.deepEqual(await pulledRuns(gateway, staged, 1), [staged.runId]);
});

test("a sync that cannot be handed out goes back into the queue", async (t) => {
	const gateway = await openGateway(t);
	const staged = await gateway.stage(idle);
	const status = await addSync(gateway, staged);
	await assert.rejects(
		interrupted("latestRoomArtifacts", breaks, () => pull(gateway, staged, 1)),
		/The database is gone/,
	);
	assert.equal(await status(), "pending");
	assert.equal((await pull(gateway, staged, 1))?.syncTasks?.length, 1);
});

test("a session that has ended gets no syncs", async (t) => {
	const gateway = await openGateway(t);
	const staged = await gateway.stage({ ...idle, connected: "none" });
	const status = await addSync(gateway, staged);
	assert.deepEqual((await pull(gateway, staged, 1))?.syncTasks, []);
	assert.equal(await status(), "pending");
});

test("steps that arrive as a run begins to wait do not give it a lease again", async (t) => {
	const { stage, store, coordinator } = await openGateway(t);
	const { runId, machineId } = await stage(running);
	async function wait() {
		await store.renewDurableRunLease({
			runId,
			epoch: 1,
			leaseExpiresAt: null,
			status: "waiting",
			graceSince: at(0),
			graceDeadline: at(10),
			updatedAt: at(0),
		});
	}
	const isTaken = await interrupted("renewDurableRunLease", wait, () =>
		coordinator.recordMachineSteps(machineId, runId, {
			epoch: 1,
			batch: 0,
			steps: [{ kind: "note", text: "Reading" }],
		}),
	);
	assert.equal(isTaken, true);
	const run = await store.durableRun(runId);
	assert.deepEqual([run?.status, run?.leaseExpiresAt], ["waiting", null]);
});

test("a run may start over although its agent wrote that it did", async (t) => {
	const gateway = await openGateway(t);
	const staged = await gateway.stage(unsent);
	const text = "测试说明：连接中断后，已从头重新运行。";
	await gateway.rooms.withRoom(gateway.deliveryId, (room) =>
		room.append([
			{
				kind: "run.progress",
				runId: staged.runId,
				step: { kind: "note", text },
			},
		]),
	);
	const jobs: RunId[] = await pulledRuns(gateway, staged, 1);
	assert.deepEqual(jobs, [staged.runId]);
});

test("whoever queued a run gets an answer while the outbox is slow or away", async (t) => {
	const { coordinator, pass } = await openGateway(t);
	await coordinator.drainOutboxOnce();
	await interrupted("claimOutbox", breaks, () =>
		coordinator.waitForQueuedRuns(),
	);

	const slow = createGate();
	let hasAnswer = false;
	const answer = interrupted("claimOutbox", slow.hook, async () => {
		await coordinator.waitForQueuedRuns();
		hasAnswer = true;
	});
	await slow.reached;
	await pass(1, 1);
	assert.equal(hasAnswer, false);
	await pass(1, 1);
	await answer;
	slow.release();
});

test("many who ask at once wait for one more look at the outbox", async (t) => {
	const { coordinator } = await openGateway(t);
	await coordinator.drainOutboxOnce();
	let looks = 0;
	await gateScope.run(
		{
			beforeStore: {
				claimOutbox: async () => {
					looks += 1;
				},
			},
		},
		() =>
			Promise.all(
				Array.from({ length: 20 }, () => coordinator.drainOutboxOnce()),
			),
	);
	assert.equal(looks, 2);
});
