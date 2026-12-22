import assert from "node:assert/strict";
import { test } from "node:test";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import { version } from "../../../../packages/contract/src/version.ts";
import {
	checkRows,
	createLegacyStreamSpy,
	type Gateway,
	machineName,
	type Outcome,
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

function outcomeOf(pulled: Pulled) {
	if (pulled === undefined) return "unknown machine";
	if (pulled.replaced) return "replaced";
	const parts = [
		...pulled.jobs.map(() => "job"),
		...pulled.abortRunIds.map(() => "abort"),
	];
	return parts.join(", ") || "nothing";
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

	const unready = await gateway.stage(queued);
	await gateway.store.recordMachinePrograms({
		id: unready.machineId,
		connectionId: unready.sessions.first,
		programs: {
			...readyReport(),
			"claude-code": { installed: false, loggedIn: false, hint: "Install it." },
		},
		at: at(0),
	});
	assert.equal(await pull(1)(unready), "nothing");
	assert.deepEqual((await unready.changes()).story, [
		"failed: machine-not-ready",
	]);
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
		["job", idle, ({ machineId }) => gateway.queueRun("machine", machineId)],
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
});

test("an open stream gets its jobs, and nothing once it is closed", async (t) => {
	const gateway = await openGateway(t);
	const { coordinator, store, deliveryId, ownerId } = gateway;
	async function open(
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
		return { ...spy, close };
	}

	for (const isDelivered of [true, false]) {
		const staged = await gateway.stage(idle);
		const { machineId, sessions } = staged;
		const runId = await gateway.queueRun("machine", machineId, { isDelivered });
		const stream = await open(staged);
		await coordinator.reportLegacyPrograms(
			machineId,
			sessions.first,
			readyReport(),
		);
		assert.equal((await stream.nextJob).runId, runId);
		await stream.close();
		await coordinator.cancelRun(deliveryId, runId);
		assert.deepEqual(
			stream.events.map(({ kind }) => kind),
			["job"],
		);

		const next = await open(staged, "second");
		await store.revokeMachine(machineId, ownerId, at(0));
		await coordinator.revokeMachine(machineId);
		assert.deepEqual([stream.ends, next.ends], [[], ["aborted"]]);
	}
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
