import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "../../../../packages/contract/src/ids.ts";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import {
	checkRows,
	type Gateway,
	interrupted,
	type Outcome,
	openGateway,
	pullContract,
	running,
	type Scene,
	type Staged,
	streamContract,
	whereabouts,
} from "../../gateway-testing.ts";
import { at } from "../../run-queue-testing.ts";

type Row = [Partial<Scene>, Outcome<string>];

const finished = { status: "finished" };
const leaseEnded = { ...finished, leaseExpiresAt: null };
const cancelled = { story: ["cancelled"] };
const lost = { story: ["failed: machine-disconnected", "card: timeout"] };
const neverBack = { story: ["failed: machine-offline", "card: timeout"] };
const revoked = { story: ["failed: machine-revoked", "card: revoked"] };

const overdue: Scene = { ...running, lease: 0, seen: -1 };
const waiting: Partial<Scene> = { status: "waiting", lease: null, grace: 5 };
const settling: Partial<Scene> = { status: "settling", lease: null };
const queued: Partial<Scene> = {
	epoch: 0,
	status: "queued",
	lease: null,
	started: false,
	dispatched: false,
};
const away: Partial<Scene> = { connected: "none" };
const stream: Partial<Scene> = { contract: streamContract };

function waits(since: number, until: number) {
	return {
		run: {
			status: "waiting",
			leaseExpiresAt: null,
			graceSince: since,
			graceDeadline: until,
		},
		story: [`waits from ${since} to ${until}`],
	};
}

const leases: Row[] = [
	[{ lease: 1 }, { answer: "connected" }],
	// The lease outlives the silence of the machine, so nobody hangs up on it.
	[{ lease: 1, seen: -10 }, { answer: "connected" }],
	[{}, { answer: "connected", ...waits(-1, 9) }],
	// The machine never got it, so the next pull may take it again.
	[
		{ dispatched: false },
		{
			answer: "connected",
			run: { ...waits(-1, 9).run, reranPending: true },
			story: waits(-1, 9).story,
		},
	],
	[
		{ grace: 5 },
		{
			answer: "connected",
			run: { status: "waiting", leaseExpiresAt: null },
			story: ["waits from -51 to 5"],
		},
	],
	[{ connected: "second" }, { answer: "connected", ...waits(-1, 9) }],
	[away, { answer: "gone until 9", ...waits(-1, 9) }],
	[{ seen: -4.4 }, { answer: "connected", ...waits(-4.4, 5.6) }],
	[{ seen: -4.5 }, { answer: "gone until 5.5", ...waits(-4.5, 5.5) }],
	[{ seen: -10 }, { answer: "gone until 0", run: leaseEnded, ...lost }],
	[
		{ connected: "revoked" },
		{ answer: "revoked", run: leaseEnded, ...revoked },
	],
	[{ cancelled: true }, { answer: "connected", run: leaseEnded, ...cancelled }],
	[
		{ ...stream, seen: -74 },
		{ answer: "connected", run: { leaseExpiresAt: 75 } },
	],
	[
		{ ...stream, seen: -75 },
		{ answer: "gone until -65", run: leaseEnded, ...lost },
	],
	[
		{ ...stream, connected: "second", dispatched: false },
		{ answer: "connected", ...waits(-1, 9) },
	],
	[{ host: "server", lease: 1 }, { answer: "connected" }],
	[
		{ host: "server" },
		{
			answer: "connected",
			run: leaseEnded,
			story: ["failed: server-restarted"],
		},
	],
];

const graces: Row[] = [
	[{ ...waiting, grace: 1 }, { answer: "connected" }],
	[
		{ ...waiting, grace: 0 },
		{ answer: "connected", run: finished, ...lost },
	],
	[
		{ ...waiting, started: false, dispatched: false, grace: 0 },
		{ answer: "connected", run: finished, ...neverBack },
	],
	[
		{ ...waiting, cancelled: true },
		{ answer: "connected", run: finished, ...cancelled },
	],
	[
		{ ...waiting, ...away, grace: 0, machineGrace: 0 },
		{ answer: "gone", run: finished, ...lost },
	],
	[
		{ ...waiting, ...away, grace: 0, machineGrace: 1 },
		{ answer: "gone until 1", run: finished, ...lost },
	],
	[{ ...settling, grace: 1 }, { answer: "connected" }],
	[
		{ ...settling, grace: 0 },
		{ answer: "connected", run: finished, ...lost },
	],
	[settling, { answer: "connected" }],
	[{ ...settling, lease: 1 }, { answer: "connected" }],
	// Its result may still come while the machine can return.
	[
		{ ...settling, lease: 0, seen: -9 },
		{ answer: "connected", run: { leaseExpiresAt: null, graceDeadline: 1 } },
	],
	[
		{ ...settling, lease: 0, seen: -10 },
		{ answer: "connected", run: leaseEnded, ...lost },
	],
	[
		{ ...settling, cancelled: true },
		{ answer: "connected", run: finished, ...cancelled },
	],
];

const queue: Row[] = [
	[queued, { answer: "connected" }],
	// It dropped, and nobody has noticed yet.
	[
		{ ...queued, seen: -5 },
		{
			answer: "connected",
			run: { status: "waiting", graceSince: 0, graceDeadline: 5 },
			story: ["waits from 0 to 5"],
		},
	],
	[
		{ ...queued, cancelled: true },
		{ answer: "connected", run: finished, ...cancelled },
	],
	[
		{ ...queued, ...away, seen: -1, machineGrace: 5 },
		{
			answer: "gone until 5",
			run: { status: "waiting", graceSince: 0, graceDeadline: 9 },
			story: ["waits from 0 to 9"],
		},
	],
	[
		{ ...queued, ...away, seen: -10, machineGrace: 5 },
		{
			answer: "gone until 5",
			run: { status: "waiting", graceSince: 0, graceDeadline: 5 },
			story: ["waits from 0 to 5"],
		},
	],
	[
		{ ...queued, ...away, seen: -10 },
		{ answer: "gone", run: finished, ...neverBack },
	],
	[
		{ ...queued, connected: "revoked" },
		{ answer: "revoked", run: finished, ...revoked },
	],
];

function sweeps(gateway: Gateway) {
	return async ({ machineId }: Staged) => {
		await gateway.coordinator.reconcileOnce();
		return whereabouts(gateway, machineId);
	};
}

test("a sweep ends or parks every run whose time is over, and no other", async (t) => {
	const gateway = await openGateway(t);
	const sweep = sweeps(gateway);
	await t.test("leases", () => checkRows(gateway, overdue, leases, sweep));
	await t.test("graces", () => checkRows(gateway, overdue, graces, sweep));
	await t.test("queue", () => checkRows(gateway, overdue, queue, sweep));

	await t.test("an open pull keeps an overdue lease", async () => {
		const staged = await gateway.stage({ ...overdue, seen: -20 });
		const client = new AbortController();
		const { machineId, sessions } = staged;
		const pull = gateway.startPull(machineId, sessions.first, client.signal);
		await pull.waits;
		await gateway.coordinator.reconcileOnce();
		assert.deepEqual(await staged.changes(), {
			run: { leaseExpiresAt: 4.5 },
			story: [],
		});
		client.abort();
		await pull.answer;
	});
});

test("a run that a machine took and never started waits on as the room already said", async (t) => {
	const gateway = await openGateway(t);
	const { store, coordinator } = gateway;
	const { runId, machineId, sessions, changes } = await gateway.stage({
		...running,
		...waiting,
		started: false,
		dispatched: false,
		seen: -1,
	});
	const [taken] = await store.claimMachineRuns({
		machineId,
		connectionId: sessions.first,
		readyRunners: ["claude-code"],
		limit: 1,
		onlyRunId: runId,
		nowIso: at(-4),
		leaseExpiresAtIso: at(0),
	});
	assert.equal(taken?.status, "leased");
	await coordinator.reconcileOnce();
	const { run, story } = await changes();
	assert.deepEqual(story, []);
	assert.deepEqual(
		{ status: run.status ?? "waiting", rerun: run.reranPending },
		{ status: "waiting", rerun: true },
	);
	assert.equal((await store.durableRun(runId))?.graceDeadline, at(5));
});

test("an upload that nobody sent goes with the next sweep, or within a minute", async (t) => {
	const { store, deliveryId, coordinator, pass } = await openGateway(t);
	async function abandon() {
		const id = newId.image();
		await store.insertImageClaim({
			id,
			deliveryId,
			uploaderId: newId.member(),
			name: "chart.png",
			mediaType: "image/png",
			bytes: 5,
			objectKey: `staging/${id}`,
			status: "pending",
			createdAt: at(-60),
			expiresAt: at(0),
		});
		return async () => (await store.imageClaim(deliveryId, id)) === undefined;
	}
	for (let sweep = 0; sweep < 2; sweep += 1) {
		const isGone = await abandon();
		await coordinator.reconcileOnce();
		assert.equal(await isGone(), true);
	}
	const isGone = await abandon();
	await pass(58);
	assert.equal(await isGone(), false);
	await pass(2);
	assert.equal(await isGone(), true);
});

test("a sweep loses to a stop or a machine that comes first", async (t) => {
	const gateway = await openGateway(t);
	const { store, coordinator } = gateway;
	const lateScenes: Array<Partial<Scene>> = [
		{ seen: -10 },
		{ connected: "revoked" },
		{ ...waiting, grace: 0 },
		{ ...settling, grace: 0 },
		{ ...queued, ...away, seen: -10 },
		{ ...queued, connected: "revoked" },
		{ host: "server" },
	];
	for (const scene of lateScenes) {
		for (const isClosing of [false, true]) {
			const staged = await gateway.stage({ ...overdue, ...scene });
			const server = await gateway.startAnother();
			let closed: Promise<void> | undefined;
			await interrupted(
				"in the room",
				async () => {
					await store.requestDurableRunCancel(staged.runId, at(0));
					if (isClosing) closed = server.coordinator.shutdown();
				},
				() => server.coordinator.reconcileOnce(),
			);
			await closed;
			assert.deepEqual(
				{ scene, isClosing, story: (await staged.changes()).story },
				{ scene, isClosing, story: ["cancelled"] },
			);
		}
	}

	function returns({ machineId, sessions, runId }: Staged) {
		return coordinator.heartbeatMachine(machineId, {
			connectionId: sessions.second,
			register: true,
			contractVersion: pullContract,
			programs: readyReport(),
			runs: [{ runId, epoch: 1, phase: "alive" }],
		});
	}
	const back = { leaseHolder: "second", leaseExpiresAt: 4.5 };
	const parked = await gateway.stage(overdue);
	await interrupted(
		"renewDurableRunLease",
		() => returns(parked),
		() => coordinator.reconcileOnce(),
	);
	assert.deepEqual(await parked.changes(), { run: back, story: [] });

	const busy = await gateway.stage(overdue);
	await interrupted(
		"renewDurableRunLease",
		() =>
			coordinator.recordMachineSteps(busy.machineId, busy.runId, {
				batch: 0,
				steps: [{ kind: "note", text: "Reading" }],
				epoch: 1,
			}),
		() => coordinator.reconcileOnce(),
	);
	assert.deepEqual(await busy.changes(), {
		run: { stepCount: 1, nextBatch: 1, leaseExpiresAt: 4.5 },
		story: ["step: note"],
	});

	for (const scene of [
		{ seen: -10 },
		{ ...waiting, grace: 0 },
		{ ...settling, grace: 0 },
	]) {
		const staged = await gateway.stage({ ...overdue, ...scene });
		await interrupted(
			"in the room",
			() => returns(staged),
			() => coordinator.reconcileOnce(),
		);
		const { run, story } = await staged.changes();
		assert.equal((await store.durableRun(staged.runId))?.status, "leased");
		assert.equal(run.leaseHolder, "second");
		assert.ok(!story.some((line) => line.startsWith("failed")));
	}
});

test("a mention of a machine agent queues, waits or fails by where the machine is", async (t) => {
	const gateway = await openGateway(t);
	const idle: Scene = { ...running, status: "finished" };
	const rows: Row[] = [
		[{}, { answer: "queued" }],
		[{ seen: -5 }, { answer: "waiting, waits from 0 to 5" }],
		[{ ...away, seen: -1 }, { answer: "waiting, waits from 0 to 9" }],
		[
			{ ...away, seen: -10, machineGrace: 5 },
			{ answer: "waiting, waits from 0 to 5" },
		],
		[
			{ ...away, seen: -10 },
			{ answer: "finished, failed: machine-offline, card: timeout" },
		],
		[
			{ connected: "revoked" },
			{ answer: "finished, failed: machine-revoked, card: revoked" },
		],
	];
	await checkRows(gateway, idle, rows, async ({ machineId }) => {
		const runId = await gateway.queueRun(machineId);
		const run = await gateway.store.durableRun(runId);
		const story = await gateway.storyOf(runId);
		return [run?.status, ...story].join(", ");
	});
});

test("a machine that is back in time keeps the run that was about to wait for it", async (t) => {
	const gateway = await openGateway(t);
	const { coordinator, store } = gateway;
	const { machineId, sessions } = await gateway.stage({
		...running,
		...away,
		status: "finished",
		seen: -1,
	});
	const runId = await gateway.queueRun(machineId, { isDelivered: false });
	await interrupted(
		"renewDurableRunLease",
		() =>
			coordinator.heartbeatMachine(machineId, {
				connectionId: sessions.second,
				register: true,
				contractVersion: pullContract,
				runs: [{ runId, epoch: 1, phase: "alive" }],
			}),
		() => coordinator.drainOutboxOnce(),
	);
	const run = await store.durableRun(runId);
	assert.deepEqual(
		{
			status: run?.status,
			holder: run?.leaseHolder,
			until: run?.leaseExpiresAt,
		},
		{ status: "leased", holder: sessions.second, until: at(4.5) },
	);
	assert.deepEqual(await gateway.storyOf(runId), []);
});
