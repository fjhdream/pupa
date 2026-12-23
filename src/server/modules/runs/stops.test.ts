import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunStep } from "../../../../packages/contract/src/events.ts";
import { newId, type RunId } from "../../../../packages/contract/src/ids.ts";
import type { MachineHeartbeatRequest } from "../../../../packages/contract/src/machine-api.ts";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import { version } from "../../../../packages/contract/src/version.ts";
import type { RunRequest } from "../../../runtime/runner.ts";
import {
	checkRows,
	createGate,
	createLegacyStreamSpy,
	flushAsync,
	type Gateway,
	gateScope,
	interrupted,
	type Mention,
	type Moment,
	machineName,
	type Outcome,
	once,
	openGateway,
	pullContract,
	running,
	type Scene,
	type Session,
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
	const runId = await gateway.queueRun(machineId, {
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
	const gateway = await openGateway(t, {
		serverRunner: async (request) => {
			const answer = answers.shift();
			assert.ok(answer);
			return answer(request);
		},
	});
	const { store, coordinator, deliveryId } = gateway;

	const lasting = await gateway.queueRun("server");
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

	const stopped = await gateway.queueRun("server");
	await stoppable.promise;
	await coordinator.cancelRun(deliveryId, stopped);
	assert.deepEqual(await ending(gateway, stopped), [
		"run.started",
		"cancelled",
	]);
});

const old: Partial<Scene> = { contract: streamContract };
const waiting: Partial<Scene> = { status: "waiting", lease: null, grace: 5 };
const settling: Partial<Scene> = { status: "settling" };
const queued: Partial<Scene> = {
	epoch: 0,
	status: "queued",
	lease: null,
	started: false,
	dispatched: false,
};
const away: Partial<Scene> = { connected: "none", seen: -1 };

type Call = (staged: Staged) => Promise<unknown>;

function callsOf(gateway: Gateway) {
	const { coordinator, deliveryId } = gateway;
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
	function connectsAgain(
		{ machineId, sessions }: Staged,
		runs: MachineHeartbeatRequest["runs"],
	) {
		return coordinator.heartbeatMachine(machineId, {
			connectionId: sessions.second,
			register: true,
			contractVersion: pullContract,
			programs: readyReport(),
			runs,
		});
	}
	function goesOn(staged: Staged) {
		const { runId } = staged;
		return connectsAgain(staged, [{ runId, epoch: 1, phase: "alive" }]);
	}
	async function getsItAnew(staged: Staged) {
		await connectsAgain(staged, []);
		const pulled = await pull(coordinator, staged, "second");
		assert.equal(pulled?.jobs.length, 1);
	}
	function tells({ machineId, runId }: Staged, epoch?: number) {
		const steps: RunStep[] = [{ kind: "note", text: "Reading" }];
		return coordinator.recordMachineSteps(machineId, runId, {
			batch: 0,
			steps,
			epoch,
		});
	}
	function tellsStep(staged: Staged) {
		return tells(staged, 1);
	}
	function tellsStepWithoutEpoch(staged: Staged) {
		return tells(staged);
	}
	return {
		finishes,
		stops,
		sweeps,
		hangsUp,
		closes,
		returns,
		claims,
		goesOn,
		getsItAnew,
		tellsStep,
		tellsStepWithoutEpoch,
	};
}

function pull(
	coordinator: Gateway["coordinator"],
	{ machineId, sessions }: Staged,
	session: Session = "first",
) {
	return coordinator.pullMachineJobs(machineId, machineName, {
		connectionId: sessions[session],
		freeSlots: 1,
		waitMs: 0,
	});
}

test("a run that just ended is not said to wait or to go on", async (t) => {
	const gateway = await openGateway(t);
	const { finishes, stops, sweeps, hangsUp, closes, returns, claims } =
		callsOf(gateway);
	const races: Array<[Partial<Scene>, Call, Call, string]> = [
		[{}, hangsUp, finishes, "succeeded"],
		[old, closes, finishes, "succeeded"],
		[{ lease: 0, seen: -1 }, sweeps, finishes, "succeeded"],
		[{ ...queued, ...away }, sweeps, stops, "cancelled"],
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

test("a call that looked at a run too early does not undo what happened to it since", async (t) => {
	const gateway = await openGateway(t);
	const calls = callsOf(gateway);
	const { sweeps, hangsUp, closes, goesOn, getsItAnew } = calls;
	const { tellsStep, tellsStepWithoutEpoch } = calls;
	const write = "renewDurableRunLease";
	const overdue: Partial<Scene> = { lease: 0, seen: -1 };
	const moved = { leaseHolder: "second", leaseExpiresAt: 4.5 };
	const revived = { ...moved, status: "leased" };
	const sent = { ...moved, dispatchedAt: 0 };
	const step = { stepCount: 1, nextBatch: 1 };
	const parked = { status: "waiting", leaseExpiresAt: null };

	type Changes = Pick<Outcome<unknown>, "run" | "story">;
	const races: Array<[Partial<Scene>, Call, Moment, Call, Changes]> = [
		[
			{ ...overdue, ...settling, seen: -9 },
			sweeps,
			write,
			goesOn,
			{ run: revived },
		],
		[settling, hangsUp, write, goesOn, { run: revived }],
		[old, closes, write, goesOn, { run: moved }],
		[{ ...old, ...settling }, closes, write, goesOn, { run: revived }],
		// An old machine has a longer lease than the session that took over.
		[
			old,
			tellsStep,
			write,
			goesOn,
			{ run: { ...moved, ...step }, story: ["step: note"] },
		],
		[
			{ ...old, dispatched: false },
			tellsStepWithoutEpoch,
			"in the room",
			getsItAnew,
			{
				run: { ...sent, leaseEpoch: 2, fullRestarts: 1 },
				story: ["run.recovering", "resumes after 0, from the start"],
			},
		],
		[
			{ ...queued, ...away },
			sweeps,
			write,
			getsItAnew,
			{
				run: { ...sent, status: "leased", leaseEpoch: 1, startedAt: 0 },
				story: ["run.started"],
			},
		],
		[
			{ ...old, ...overdue },
			sweeps,
			write,
			closes,
			{
				run: { ...parked, graceSince: 0, graceDeadline: 10 },
				story: ["waits from 0 to 10"],
			},
		],
		[
			{ ...overdue, connected: "revoked" },
			sweeps,
			"in the room",
			tellsStep,
			{ run: { ...step, leaseExpiresAt: 4.5 }, story: ["step: note"] },
		],
	];
	for (const [differs, call, where, happens, expected] of races) {
		const staged = await gateway.stage({ ...running, ...differs });
		await interrupted(
			where,
			() => happens(staged),
			() => call(staged),
		);
		const { run, story } = await staged.changes();
		const { job: _job, seenContext: _seenContext, ...lease } = run;
		const race = [differs, call.name, happens.name];
		assert.deepEqual(
			{ race, run: lease, story },
			{ race, run: {}, story: [], ...expected },
		);
	}
});

test("a sweep renews no lease for a session that has lost the run", async (t) => {
	const gateway = await openGateway(t);
	const { sweeps, goesOn } = callsOf(gateway);
	const { stage, pass } = gateway;
	const staged = await stage({ ...running, ...old, lease: 5.5 });
	// The heartbeat takes longer than the lease that it asks for.
	const slow = createGate();
	const heartbeat = gateScope.run(
		{ afterStore: { machineState: slow.hook } },
		() => goesOn(staged),
	);
	await slow.reached;
	await pass(5, 1);
	await pass(0.7, 1);
	await interrupted(
		"renewDurableRunLease",
		async () => {
			slow.release();
			await heartbeat;
		},
		sweeps,
	);
	assert.deepEqual(await staged.changes(), {
		run: { leaseHolder: "second", leaseExpiresAt: 4.5 },
		story: [],
	});
});

test("a stop that comes before a failure is stored is what the room says", async (t) => {
	const gateway = await openGateway(t);
	const { store, coordinator, storyOf } = gateway;
	const late: Mention = { isDelivered: false };
	const rows: Array<[Partial<Scene>, Mention, Call]> = [
		[{ connected: "revoked" }, late, () => coordinator.drainOutboxOnce()],
		[{ ...away, seen: -10 }, late, () => coordinator.drainOutboxOnce()],
		[{ reported: false }, {}, lacksProgram],
		[{}, { hasTrigger: false }, (staged) => pull(coordinator, staged)],
	];
	async function lacksProgram(staged: Staged) {
		const { machineId, sessions } = staged;
		const hint = "Install it.";
		const notInstalled = { installed: false, loggedIn: false, hint };
		await store.recordMachinePrograms({
			id: machineId,
			connectionId: sessions.first,
			programs: { ...readyReport(), "claude-code": notInstalled },
			at: at(0),
		});
		await pull(coordinator, staged);
	}
	for (const [scene, mention, call] of rows) {
		const idle: Scene = { ...running, status: "finished", ...scene };
		const staged = await gateway.stage(idle);
		const runId = await gateway.queueRun(staged.machineId, mention);
		await interrupted(
			"in the room",
			() => store.requestDurableRunCancel(runId, at(0)),
			() => call(staged),
		);
		assert.deepEqual(
			{ scene, mention, story: await storyOf(runId) },
			{ scene, mention, story: ["cancelled"] },
		);
	}
});

test("a stop that comes just before a job leaves keeps the job from its machine", async (t) => {
	const gateway = await openGateway(t);
	const { coordinator, deliveryId, quiet, storyOf } = gateway;
	const { machineId, sessions } = await gateway.stage({
		...running,
		...old,
		status: "finished",
	});
	const { connection, events } = createLegacyStreamSpy();
	await coordinator.connectLegacyStream(
		machineId,
		machineName,
		sessions.first,
		connection,
		version(streamContract),
	);
	const runId = await gateway.queueRun(machineId);
	await gateScope.run(
		{
			afterStore: {
				markMachineRunsDispatched: once(() =>
					coordinator.cancelRun(deliveryId, runId),
				),
			},
		},
		() =>
			coordinator.reportLegacyPrograms(
				machineId,
				sessions.first,
				readyReport(),
			),
	);
	await quiet();
	assert.deepEqual(events, [{ kind: "cancel", runId }]);
	assert.deepEqual(await storyOf(runId), ["run.started", "cancelled"]);
});

async function ending({ store, storyOf }: Gateway, runId: RunId) {
	while ((await store.durableRun(runId))?.status !== "finished") {
		await flushAsync();
	}
	return storyOf(runId);
}
