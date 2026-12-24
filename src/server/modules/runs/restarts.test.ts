import assert from "node:assert/strict";
import { test } from "node:test";
import type { EventBody } from "../../../../packages/contract/src/events.ts";
import type { RunId } from "../../../../packages/contract/src/ids.ts";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import {
	type Gateway,
	gateScope,
	machineName,
	openGateway,
	pullContract,
	running,
	type Scene,
	type Staged,
} from "../../gateway-testing.ts";
import { at } from "../../run-queue-testing.ts";

const idle: Scene = { ...running, status: "finished" };
const away: Scene = { ...idle, connected: "none", seen: -2 };

// The room knows of the run, and the queue has no trace of it.
async function queueUntracked(
	{ store, queueRun }: Gateway,
	host: Parameters<Gateway["queueRun"]>[0],
) {
	const runId = await queueRun(host, { isDelivered: false });
	await store.completeOutbox(`obx_run_${runId}`, at(0));
	return runId;
}

test("a server that starts takes over the runs that only a room knows", async (t) => {
	const gateway = await openGateway(t);
	const { store, rooms, deliveryId, storyOf } = gateway;
	function starts(runId: RunId): EventBody[] {
		return [{ kind: "run.started", runId }];
	}
	function works(runId: RunId): EventBody[] {
		const step = { kind: "note", text: "Reading" } as const;
		return [...starts(runId), { kind: "run.progress", runId, step }];
	}
	function waitsUntil(runId: RunId, second: number): EventBody[] {
		const deadline = at(second);
		return [{ kind: "run.waiting", runId, since: at(-3), deadline }];
	}
	const parked = {
		status: "waiting",
		holder: "adopted",
		epoch: 0,
		steps: 0,
		restarts: 0,
	};
	function startsOver(runId: RunId): EventBody[] {
		const again = { interruptedMs: 1_000, reran: true };
		return [...starts(runId), { kind: "run.resumed", runId, ...again }];
	}
	const rows = [
		{
			machine: away,
			events: () => [],
			story: ["waits from -2 to 8"],
			run: { ...parked, since: at(-2), until: at(8), startedAt: null },
		},
		{
			machine: away,
			events: works,
			story: ["run.started", "step: note", "waits from -2 to 8"],
			run: {
				...parked,
				since: at(-2),
				until: at(8),
				startedAt: at(0),
				steps: 1,
			},
		},
		{
			machine: away,
			events: startsOver,
			story: [
				"run.started",
				"resumes after 1, from the start",
				"waits from -2 to 8",
			],
			run: {
				...parked,
				since: at(-2),
				until: at(8),
				startedAt: at(0),
				steps: 1,
				restarts: 1,
			},
		},
		{
			machine: { ...away, seen: -60 },
			events: (runId: RunId) => waitsUntil(runId, 5),
			story: ["waits from -3 to 5"],
			run: { ...parked, since: at(-3), until: at(5), startedAt: null },
		},
		{
			machine: { ...away, seen: -60 },
			events: (runId: RunId) => [...starts(runId), ...waitsUntil(runId, 5)],
			story: ["run.started", "waits from -3 to 5"],
			run: { ...parked, since: at(-3), until: at(5), startedAt: at(0) },
		},
		{
			machine: away,
			events: (runId: RunId) => [...starts(runId), ...waitsUntil(runId, 0)],
			story: [
				"run.started",
				"waits from -3 to 0",
				"failed: machine-disconnected",
			],
			run: undefined,
		},
		{
			machine: { ...away, seen: -10 },
			events: () => [],
			story: ["failed: machine-offline"],
			run: undefined,
		},
		{
			machine: { ...away, seen: -10 },
			events: starts,
			story: ["run.started", "failed: machine-disconnected"],
			run: undefined,
		},
		{
			machine: { ...away, connected: "revoked" },
			events: starts,
			story: ["run.started", "failed: server-restarted"],
			run: undefined,
		},
		{
			machine: undefined,
			events: starts,
			story: ["run.started", "failed: server-restarted"],
			run: undefined,
		},
	] as const;
	const runIds: RunId[] = [];
	for (const { machine, events } of rows) {
		const host =
			machine === undefined
				? "server"
				: (await gateway.stage(machine)).machineId;
		const runId = await queueUntracked(gateway, host);
		await rooms.withRoom(deliveryId, (room) => room.append(events(runId)));
		runIds.push(runId);
	}

	await gateway.startAnother({ adoptsRuns: true });
	for (const [index, runId] of runIds.entries()) {
		const run = await store.durableRun(runId);
		assert.deepEqual(
			{
				index,
				story: await storyOf(runId),
				run: run && {
					status: run.status,
					holder: run.leaseHolder,
					epoch: run.leaseEpoch,
					steps: run.stepCount,
					since: run.graceSince,
					until: run.graceDeadline,
					startedAt: run.startedAt,
					restarts: run.fullRestarts,
				},
			},
			{ index, story: rows[index]?.story, run: rows[index]?.run },
		);
	}
});

test("a run that a starting server took over goes on once its machine is back", async (t) => {
	const gateway = await openGateway(t);
	const { store, rooms, deliveryId, storyOf } = gateway;
	const [working, queued, lost] = [
		await gateway.stage(away),
		await gateway.stage(away),
		await gateway.stage(away),
	];
	const [worked, waited, gone] = [
		await queueUntracked(gateway, working.machineId),
		await queueUntracked(gateway, queued.machineId),
		await queueUntracked(gateway, lost.machineId),
	];
	await rooms.withRoom(deliveryId, (room) =>
		room.append([{ kind: "run.started", runId: worked }]),
	);
	const next = await gateway.startAnother({ adoptsRuns: true });
	function returns({ machineId, sessions }: Staged, runIds: RunId[]) {
		return next.coordinator.heartbeatMachine(machineId, {
			connectionId: sessions.second,
			register: true,
			contractVersion: pullContract,
			programs: readyReport(),
			runs: runIds.map((runId) => ({ runId, epoch: 1, phase: "alive" })),
		});
	}

	const back = await returns(working, [worked]);
	assert.deepEqual([back?.keepRunIds, back?.abortRunIds], [[worked], []]);
	const result = { kind: "replied", reply: "Done.", epoch: 1 } as const;
	const { coordinator } = next;
	await coordinator.finishMachineRun(working.machineId, worked, result);
	assert.equal((await storyOf(worked)).at(-1), "succeeded");

	await returns(queued, []);
	const pulled = await coordinator.pullMachineJobs(
		queued.machineId,
		machineName,
		{ connectionId: queued.sessions.second, freeSlots: 1, waitMs: 0 },
	);
	assert.deepEqual(
		pulled?.jobs.map(({ runId }) => runId),
		[waited],
	);

	await gateway.pass(7);
	assert.equal((await store.durableRun(gone))?.status, "waiting");
	await gateway.pass(1);
	assert.deepEqual(await storyOf(gone), [
		"waits from -2 to 8",
		"failed: machine-offline",
		"card: timeout",
	]);
});

test("a server that starts leaves alone what the queue knows, and closes what the room ended", async (t) => {
	const gateway = await openGateway(t);
	const { store, rooms, deliveryId, storyOf } = gateway;
	const { machineId } = await gateway.stage(idle);
	const inRow = await gateway.queueRun(machineId);
	const ended = await gateway.queueRun(machineId);
	const outcome = { kind: "cancelled" } as const;
	await rooms.withRoom(deliveryId, (room) =>
		room.append([{ kind: "run.finished", runId: ended, outcome }]),
	);
	// Last, because each run that is delivered takes the waiting ones with it.
	const inOutbox = await gateway.queueRun(machineId, { isDelivered: false });
	assert.equal(await store.durableRun(inOutbox), undefined);
	await gateway.startAnother({ adoptsRuns: true });
	for (const runId of [inRow, inOutbox]) {
		assert.equal((await store.durableRun(runId))?.status, "queued");
		assert.deepEqual(await storyOf(runId), []);
	}
	assert.equal((await store.durableRun(ended))?.status, "finished");
	assert.deepEqual(await storyOf(ended), ["cancelled"]);
});

test("a run on the server starts at the next tick when nobody told its worker", async (t) => {
	for (const role of ["worker", "all"] as const) {
		await t.test(role, async (t) => {
			const gateway = await openGateway(t);
			const { queueRun, quiet, pass, storyOf, ending } = gateway;
			await gateway.startAnother({
				role,
				serverRunner: async () => ({ reply: "Done." }),
			});
			// The other server may take the entry at the first tick, and only the
			// second one finds the run.
			for (const [isDelivered, ticks] of [
				[true, 1],
				[false, 2],
			] as const) {
				await quiet();
				const runId = await queueRun("server", { isDelivered });
				await quiet();
				assert.deepEqual(await storyOf(runId), []);
				for (let tick = 0; tick < ticks; tick += 1) {
					await pass(2);
				}
				assert.deepEqual(await ending(runId), ["run.started", "succeeded"]);
			}
		});
	}
});

test("a server whose database fails once says so and goes on", async (t) => {
	const failures = [
		["all", "claimOutbox", "coordinator.reconcile_failed"],
		["worker", "claimOutbox", "coordinator.outbox_failed"],
		["worker", "claimServerRun", "coordinator.worker_failed"],
	] as const;
	async function fails() {
		throw new Error("The database is gone.");
	}
	for (const [role, call, name] of failures) {
		await t.test(`${role}, ${call}`, async (t) => {
			const gateway = await openGateway(t, {
				role,
				serverRunner: async () => ({ reply: "Done." }),
			});
			const { queueRun, quiet, pass, ending, errors } = gateway;
			await quiet();
			await gateScope.run({ beforeStore: { [call]: fails } }, () => pass(2));
			assert.deepEqual(errors, [name]);
			const runId = await queueRun("server", { isDelivered: false });
			await pass(2);
			assert.deepEqual(await ending(runId), ["run.started", "succeeded"]);
			assert.deepEqual(errors, [name]);
		});
	}
});

test("a run whose recovery card cannot be written has still failed", async (t) => {
	const { stage, coordinator, store, errors } = await openGateway(t);
	const { runId, changes } = await stage({
		...running,
		status: "waiting",
		lease: null,
		grace: 0,
	});
	await gateScope.run(
		{
			beforeWithRoom: async () => {
				const run = await store.durableRun(runId);
				if (run?.status === "finished") throw new Error("The room is gone.");
			},
		},
		() => coordinator.reconcileOnce(),
	);
	assert.deepEqual((await changes()).story, ["failed: machine-disconnected"]);
	assert.deepEqual(errors, ["recovery.card_failed"]);
});
