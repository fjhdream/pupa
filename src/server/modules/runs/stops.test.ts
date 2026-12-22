import assert from "node:assert/strict";
import { test } from "node:test";
import { newId, type RunId } from "../../../../packages/contract/src/ids.ts";
import { version } from "../../../../packages/contract/src/version.ts";
import type { RunRequest } from "../../../runtime/runner.ts";
import {
	checkRows,
	createLegacyStreamSpy,
	flushAsync,
	type Gateway,
	gateScope,
	machineName,
	type Outcome,
	openGateway,
	running,
	type Scene,
	type Staged,
	streamContract,
} from "../../gateway-testing.ts";
import { at } from "../../run-queue-testing.ts";

test("a stop ends a run that no agent works on, and reaches the agent of one that does", async (t) => {
	const gateway = await openGateway(t);
	const { coordinator, deliveryId } = gateway;
	const ended = {
		answer: ["cancel"],
		run: { status: "finished", cancelRequested: true },
		story: ["cancelled"],
	};
	const rows: Array<[Partial<Scene>, Outcome<string[]>]> = [
		[{}, { answer: ["cancel"], run: { cancelRequested: true } }],
		[{ status: "waiting", lease: null, grace: 5 }, ended],
		[{ status: "settling", lease: null }, ended],
		[
			{ status: "queued", lease: null, started: false, dispatched: false },
			ended,
		],
		[{ status: "finished" }, { answer: [] }],
	];
	await checkRows(
		gateway,
		{ ...running, contract: streamContract },
		rows,
		async ({ machineId, sessions, runId }) => {
			const { connection, events } = createLegacyStreamSpy();
			await coordinator.connectLegacyStream(
				machineId,
				machineName,
				sessions.first,
				connection,
				version(streamContract),
			);
			await coordinator.cancelRun(deliveryId, runId);
			return events.map(({ kind }) => kind);
		},
	);
});

test("a stop holds for a run that has not reached the queue yet", async (t) => {
	const gateway = await openGateway(t);
	const { store, coordinator, deliveryId } = gateway;
	const { machineId, sessions } = await gateway.stage({
		...running,
		status: "finished",
	});
	const runId = await gateway.queueRun("machine", machineId, {
		isDelivered: false,
	});
	await coordinator.cancelRun(deliveryId, runId);
	assert.deepEqual(await gateway.storyOf(runId), ["cancelled"]);

	const pulled = await coordinator.pullMachineJobs(machineId, machineName, {
		connectionId: sessions.first,
		freeSlots: 1,
		waitMs: 0,
	});
	assert.deepEqual(pulled?.jobs, []);
	assert.equal((await store.durableRun(runId))?.status, "finished");
	assert.deepEqual(await gateway.storyOf(runId), ["cancelled"]);

	await coordinator.cancelRun(deliveryId, newId.run());
});

test("an agent on the server works until it is done or stopped, however long it takes", async (t) => {
	const working = Promise.withResolvers<RunRequest>();
	const released = Promise.withResolvers<{ reply: string }>();
	const answers = [
		(request: RunRequest) => {
			working.resolve(request);
			return released.promise;
		},
		(request: RunRequest) =>
			new Promise<never>((_, reject) => {
				request.signal.addEventListener("abort", () =>
					reject(new Error("Stopped.")),
				);
				stoppable.resolve(request);
			}),
	];
	const stoppable = Promise.withResolvers<RunRequest>();
	const gateway = await openGateway(t, async (request) => {
		const answer = answers.shift();
		assert.ok(answer);
		return answer(request);
	});
	const { store, coordinator, deliveryId } = gateway;
	const { machineId } = await gateway.stage({ ...running, status: "finished" });

	const lasting = await gateway.queueRun("server", machineId);
	await working.promise;
	const claimed = await store.durableRun(lasting);
	assert.equal(claimed?.status, "leased");
	await store.renewDurableRunLease({
		runId: lasting,
		epoch: claimed.leaseEpoch,
		leaseExpiresAt: at(-1),
		updatedAt: at(0),
	});
	await coordinator.reconcileOnce();
	const renewed = await store.durableRun(lasting);
	assert.ok(Date.parse(renewed?.leaseExpiresAt ?? "") > Date.parse(at(0)));
	released.resolve({ reply: "Done." });
	assert.deepEqual(await ending(gateway, lasting), [
		"run.started",
		"succeeded",
	]);

	const stopped = await gateway.queueRun("server", machineId);
	await stoppable.promise;
	await coordinator.cancelRun(deliveryId, stopped);
	assert.deepEqual(await ending(gateway, stopped), [
		"run.started",
		"cancelled",
	]);
});

test("a run that just ended is not said to wait or to go on", async (t) => {
	const gateway = await openGateway(t);
	const { coordinator, deliveryId } = gateway;
	const waiting: Partial<Scene> = { status: "waiting", lease: null, grace: 5 };
	const old: Partial<Scene> = { contract: streamContract };
	const queued: Partial<Scene> = {
		epoch: 0,
		status: "queued",
		lease: null,
		started: false,
		dispatched: false,
	};
	function finishes({ machineId, runId }: Staged) {
		return coordinator.finishMachineRun(machineId, runId, {
			kind: "replied",
			reply: "Done.",
			epoch: 1,
		});
	}
	function stops({ runId }: Staged) {
		return coordinator.cancelRun(deliveryId, runId);
	}
	function sweeps() {
		return coordinator.reconcileOnce();
	}
	async function hangsUp({ machineId, sessions }: Staged) {
		const client = new AbortController();
		const pull = gateway.startPull(machineId, sessions.first, client.signal);
		await pull.waits;
		client.abort();
		await pull.answer;
	}
	async function closes({ machineId, sessions }: Staged) {
		const close = await coordinator.connectLegacyStream(
			machineId,
			machineName,
			sessions.first,
			createLegacyStreamSpy().connection,
			version(streamContract),
		);
		await close();
	}
	function returns({ machineId, sessions, runId }: Staged) {
		return coordinator.heartbeatMachine(machineId, {
			connectionId: sessions.first,
			runs: [{ runId, epoch: 1, phase: "alive" }],
		});
	}
	function claims({ machineId, sessions, runId }: Staged) {
		return coordinator.claimLegacyHeld(machineId, sessions.first, [
			{ runId, phase: "alive" },
		]);
	}

	type Call = (staged: Staged) => Promise<unknown>;
	const races: Array<[Partial<Scene>, Call, Call, string]> = [
		[{}, hangsUp, finishes, "succeeded"],
		[old, closes, finishes, "succeeded"],
		[{ lease: 0, seen: -1 }, sweeps, finishes, "succeeded"],
		[{ ...queued, connected: "none", seen: -1 }, sweeps, stops, "cancelled"],
		[waiting, returns, finishes, "succeeded"],
		[{ ...old, ...waiting }, claims, finishes, "succeeded"],
	];
	for (const [scene, call, ends, story] of races) {
		const staged = await gateway.stage({ ...running, ...scene });
		let hasEnded = false;
		await gateScope.run(
			{
				afterStore: {
					renewDurableRunLease: async () => {
						if (hasEnded) return;
						hasEnded = true;
						await ends(staged);
					},
				},
			},
			() => call(staged),
		);
		assert.deepEqual((await staged.changes()).story, [story], call.name);
	}
});

async function ending({ store, storyOf }: Gateway, runId: RunId) {
	while ((await store.durableRun(runId))?.status !== "finished") {
		await flushAsync();
	}
	return storyOf(runId);
}
