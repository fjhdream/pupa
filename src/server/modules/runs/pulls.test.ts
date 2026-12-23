import assert from "node:assert/strict";
import { test } from "node:test";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import { version } from "../../../../packages/contract/src/version.ts";
import {
	checkRows,
	createLegacyStreamSpy,
	type Gateway,
	gateScope,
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
	whereabouts,
} from "../../gateway-testing.ts";
import { at } from "../../run-queue-testing.ts";

type Pulled = Awaited<ReturnType<Gateway["coordinator"]["pullMachineJobs"]>>;

const idle: Scene = { ...running, status: "finished" };
const queued: Scene = {
	...running,
	epoch: 0,
	status: "queued",
	lease: null,
	started: false,
	dispatched: false,
};
const claimed = {
	status: "leased",
	leaseHolder: "first",
	leaseEpoch: 1,
	leaseExpiresAt: 4.5,
	startedAt: 0,
	dispatchedAt: 0,
};

const notInstalled = {
	...readyReport(),
	"claude-code": { installed: false, loggedIn: false, hint: "Install it." },
};

function outcomeOf(pulled: Pulled) {
	if (pulled === undefined) return "unknown machine";
	if (pulled.replaced) return "replaced";
	const parts = [
		...pulled.jobs.map(() => "job"),
		...pulled.abortRunIds.map(() => "abort"),
	];
	return parts.join(", ") || "nothing";
}

async function openStream(
	{ coordinator }: Pick<Gateway, "coordinator">,
	{ machineId, sessions }: Staged,
	session: Session = "first",
) {
	const spy = createLegacyStreamSpy();
	const close = await coordinator.connectLegacyStream(
		machineId,
		machineName,
		sessions[session],
		spy.connection,
		version(streamContract),
	);
	function report() {
		return coordinator.reportLegacyPrograms(
			machineId,
			sessions[session],
			readyReport(),
		);
	}
	return { ...spy, close, report };
}

test("a pull answers with the jobs and stops of its own session", async (t) => {
	const gateway = await openGateway(t);
	function pull(freeSlots: number) {
		return async ({ machineId, sessions }: Staged) =>
			outcomeOf(
				await gateway.coordinator.pullMachineJobs(machineId, machineName, {
					connectionId: sessions.first,
					freeSlots,
					waitMs: 0,
				}),
			);
	}
	const stopped = {
		run: { status: "finished", leaseExpiresAt: null },
		story: ["cancelled"],
	};
	const rows: Array<[Partial<Scene>, Outcome<string>]> = [
		[{ reported: false }, { answer: "nothing" }],
		[{ connected: "second" }, { answer: "replaced" }],
		[{ connected: "none" }, { answer: "nothing" }],
		[{ connected: "revoked" }, { answer: "unknown machine" }],
	];
	await checkRows(gateway, queued, rows, pull(1));
	await checkRows(gateway, queued, [[{}, { answer: "nothing" }]], pull(0));
	await checkRows<string>(
		gateway,
		{ ...running, cancelled: true },
		[
			[{}, { answer: "abort", ...stopped }],
			[{ holder: "second" }, { answer: "nothing", ...stopped }],
		],
		pull(1),
	);

	const staged = await gateway.stage(queued);
	assert.equal(await pull(1)(staged), "job");
	const { run, story } = await staged.changes();
	const { job: _job, seenContext: _seenContext, ...lease } = run;
	assert.deepEqual(lease, claimed);
	assert.deepEqual(story, ["run.started"]);

	const waiting: Scene = { ...queued, status: "waiting", grace: 5 };
	for (const scene of [queued, waiting]) {
		const unready = await gateway.stage(scene);
		await gateway.store.recordMachinePrograms({
			id: unready.machineId,
			connectionId: unready.sessions.first,
			programs: notInstalled,
			at: at(0),
		});
		assert.equal(await pull(1)(unready), "nothing");
		assert.deepEqual((await unready.changes()).story, [
			"failed: machine-not-ready",
		]);
	}
});

test("a waiting pull hears at once what concerns its machine", async (t) => {
	const gateway = await openGateway(t);
	const { coordinator, store, deliveryId, ownerId } = gateway;
	function registers({ machineId, sessions }: Staged) {
		return coordinator.heartbeatMachine(machineId, {
			connectionId: sessions.second,
			register: true,
			runs: [],
		});
	}
	function reports({ machineId, sessions }: Staged) {
		return coordinator.heartbeatMachine(machineId, {
			connectionId: sessions.first,
			programs: readyReport(),
			runs: [],
		});
	}
	const news: Array<[string, Scene, (staged: Staged) => Promise<unknown>]> = [
		["job", idle, ({ machineId }) => gateway.queueRun(machineId)],
		["job", { ...queued, reported: false }, reports],
		["abort", running, ({ runId }) => coordinator.cancelRun(deliveryId, runId)],
		["replaced", idle, registers],
		[
			"unknown machine",
			idle,
			async ({ machineId }) => {
				await store.revokeMachine(machineId, ownerId, at(0));
				await coordinator.revokeMachine(machineId);
			},
		],
	];
	for (const [answer, scene, happens] of news) {
		const staged = await gateway.stage(scene);
		const { machineId, sessions } = staged;
		const client = new AbortController();
		const pull = gateway.startPull(machineId, sessions.first, client.signal, 1);
		await pull.waits;
		await happens(staged);
		assert.equal(outcomeOf(await pull.answer), answer);
	}

	const { machineId, sessions } = await gateway.stage({
		...idle,
		connected: "second",
	});
	const { signal } = new AbortController();
	const pull = gateway.startPull(machineId, sessions.first, signal, 1);
	const first = await Promise.race([pull.answer, pull.waits]);
	assert.ok(first, "It waits, though another session took its place.");
	assert.equal(outcomeOf(first), "replaced");
});

test("a waiting pull hears of the job that a dropped pull gives back", async (t) => {
	const gateway = await openGateway(t);
	const { coordinator } = gateway;
	const interrupted: Scene = {
		...running,
		status: "waiting",
		dispatched: false,
		rerun: true,
		grace: 5,
	};
	for (const scene of [queued, interrupted]) {
		for (const step of [
			"claimMachineRuns",
			"markMachineRunsDispatched",
		] as const) {
			const { machineId, sessions } = await gateway.stage(scene);
			const [dropped, retried] = [new AbortController(), new AbortController()];
			let next: ReturnType<Gateway["startPull"]> | undefined;
			const drops = once(async () => {
				const { signal } = retried;
				next = gateway.startPull(machineId, sessions.first, signal, 1);
				await next.waits;
				dropped.abort();
			});
			await gateScope.run({ afterStore: { [step]: drops } }, () =>
				coordinator.pullMachineJobs(
					machineId,
					machineName,
					{ connectionId: sessions.first, freeSlots: 1, waitMs: 0 },
					{ signal: dropped.signal },
				),
			);
			assert.ok(next);
			assert.equal(outcomeOf(await next.answer), "job");
		}
	}
});

test("an open stream gets its jobs, and nothing once it is closed", async (t) => {
	const gateway = await openGateway(t);
	const { coordinator, store, deliveryId, ownerId } = gateway;
	for (const isDelivered of [true, false]) {
		const staged = await gateway.stage(idle);
		const { machineId } = staged;
		const runId = await gateway.queueRun(machineId, { isDelivered });
		const stream = await openStream(gateway, staged);
		await stream.report();
		assert.equal((await stream.nextJob).runId, runId);
		await stream.close();
		await coordinator.cancelRun(deliveryId, runId);
		assert.deepEqual(
			stream.events.map(({ kind }) => kind),
			["job"],
		);

		const next = await openStream(gateway, staged, "second");
		await store.revokeMachine(machineId, ownerId, at(0));
		await coordinator.revokeMachine(machineId);
		assert.deepEqual([stream.ends, next.ends], [[], ["aborted"]]);
	}
});

test("an open stream hears of new jobs, and of a session that replaced it elsewhere", async (t) => {
	const gateway = await openGateway(t);
	const { store, queueRun, quiet } = gateway;
	const [staged, neighbour] = [
		await gateway.stage(idle),
		await gateway.stage(idle),
	];
	const { machineId } = staged;
	const stream = await openStream(gateway, staged);
	const beside = await openStream(gateway, neighbour);
	await stream.report();
	await beside.report();
	await queueRun("server");
	// A stop may reach a stream twice, and in any order with a job. A job that
	// came twice would run twice.
	function heard() {
		const jobs = stream.events.flatMap((event) =>
			event.kind === "job" ? [event.job.runId] : [],
		);
		const others = stream.events.flatMap((event) => {
			if (event.kind === "job") return [];
			return event.kind === "cancel" ? `cancel ${event.runId}` : event.kind;
		});
		return { jobs, others: new Set([...others, ...stream.ends]) };
	}
	const first = await queueRun(machineId);
	await quiet();
	assert.deepEqual(heard(), { jobs: [first], others: new Set() });

	// Another server took the stop, and this one finds it with the next job.
	await store.requestDurableRunCancel(first, at(0));
	const jobs = [first, await queueRun(machineId)];
	await quiet();
	const stop = `cancel ${first}`;
	assert.deepEqual(heard(), { jobs, others: new Set([stop]) });

	const other = await gateway.startAnother();
	const next = await openStream(other, staged, "second");
	const second = await queueRun(machineId);
	await quiet();
	const others = new Set([stop, "replaced", "closed"]);
	assert.deepEqual(heard(), { jobs, others });
	await next.report();
	assert.equal((await next.nextJob).runId, second);
	assert.deepEqual([beside.events, beside.ends, next.ends], [[], [], []]);
});

test("a stream that closes leaves the queue to the next session, which may have the program", async (t) => {
	const gateway = await openGateway(t);
	const { store, queueRun, quiet, storyOf } = gateway;
	for (const [closes, story] of [
		[false, ["failed: machine-not-ready"]],
		[true, []],
	] as const) {
		const staged = await gateway.stage(idle);
		const { machineId, sessions } = staged;
		const stream = await openStream(gateway, staged);
		await store.recordMachinePrograms({
			id: machineId,
			connectionId: sessions.first,
			programs: notInstalled,
			at: at(0),
		});
		const close = once(stream.close);
		let step: "waits" | "queued" | "told" = "waits";
		const runId = await gateScope.run(
			{
				afterStore: {
					insertDurableRun: async () => {
						step = "queued";
					},
					completeOutbox: async () => {
						if (step === "queued") step = "told";
					},
					// The stream has just looked whether its session is current.
					machineState: async () => {
						if (closes && step === "told") await close();
					},
				},
			},
			() => queueRun(machineId),
		);
		await quiet();
		assert.deepEqual(
			{ closes, story: await storyOf(runId) },
			{ closes, story },
		);
	}
});

test("a job that is about to leave goes to the session that takes over", async (t) => {
	const gateway = await openGateway(t);
	const staged = await gateway.stage(idle);
	const stream = await openStream(gateway, staged);
	const runId = await gateway.queueRun(staged.machineId);
	// Its news must not reach the stream while that reports, outside the hooks.
	await gateway.quiet();
	let next: Awaited<ReturnType<typeof openStream>> | undefined;
	await gateScope.run(
		{
			afterStore: {
				markMachineRunsDispatched: once(async () => {
					next = await openStream(gateway, staged, "second");
				}),
			},
		},
		stream.report,
	);
	await gateway.quiet();
	assert.deepEqual(stream.events, [{ kind: "replaced" }]);
	assert.ok(next);
	await next.report();
	assert.equal((await next.nextJob).runId, runId);
});

test("a stream that closes while it takes an interrupted run again leaves it until its machine is given up", async (t) => {
	const gateway = await openGateway(t);
	const staged = await gateway.stage({
		...running,
		contract: streamContract,
		status: "waiting",
		lease: null,
		dispatched: false,
		rerun: true,
		grace: 5,
	});
	const { runId, machineId } = staged;
	const stream = await openStream(gateway, staged);
	const close = once(stream.close);
	let isClaimed = false;
	await gateScope.run(
		{
			afterStore: {
				claimMachineRuns: async () => {
					isClaimed = true;
				},
			},
			beforeWithRoom: async () => {
				if (isClaimed) await close();
			},
		},
		stream.report,
	);
	await gateway.quiet();
	assert.equal(await whereabouts(gateway, machineId), "gone until 10");
	await gateway.pass(7);
	assert.equal((await gateway.store.durableRun(runId))?.status, "waiting");
	const next = await openStream(gateway, staged, "second");
	await next.report();
	assert.equal((await next.nextJob).runId, runId);
});

test("a heartbeat tells a session that it is no longer the current one", async (t) => {
	const gateway = await openGateway(t);
	const told = { keepRunIds: [], abortRunIds: [], hurry: false };
	const leaseTtlMs = gateway.coordinator.machineLeaseTtlMs;
	await checkRows(
		gateway,
		running,
		[
			[
				{ connected: "second" },
				{ answer: { ...told, leaseTtlMs, replaced: true } },
			],
			[
				{ connected: "none" },
				{
					answer: {
						...told,
						leaseTtlMs,
						replaced: false,
						sessionExpired: true,
					},
				},
			],
			[{ connected: "revoked" }, { answer: undefined }],
		],
		({ machineId, sessions }) =>
			gateway.coordinator.heartbeatMachine(machineId, {
				connectionId: sessions.first,
				runs: [],
			}),
	);
});

test("a machine that came back and has nothing left gets a whole new grace", async (t) => {
	const gateway = await openGateway(t);
	const { machineId, sessions } = await gateway.stage({
		...idle,
		contract: pullContract,
		machineGrace: 5,
	});
	const client = new AbortController();
	const pull = gateway.startPull(machineId, sessions.first, client.signal, 1);
	await pull.waits;
	client.abort();
	await pull.answer;
	assert.equal(await whereabouts(gateway, machineId), "gone until 10");
});
