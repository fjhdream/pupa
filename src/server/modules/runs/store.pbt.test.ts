import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import {
	type MemberId,
	newId,
	type RunId,
} from "../../../../packages/contract/src/ids.ts";
import { pbtOptions } from "../../../../packages/contract/src/pbt.ts";
import {
	announce,
	at,
	bringTo,
	type EntryPlan,
	emptyWorld,
	type Host,
	insertRun,
	insertWorkspace,
	openWorld,
	type QueuedRun,
	type RunPlan,
	type RunState,
	startMachineSync,
	startServerSync,
	type World,
	waitsForLock,
} from "../../run-queue-testing.ts";
import type { OutboxTopic } from "../../store.ts";
import { openPostgresStore } from "../../store-postgres.ts";
import { eventually } from "../../testing.ts";
import type { DurableRunRecord, DurableRunStatus } from "./rows.ts";

const leaseEnds = at(30);

interface AgentPlan {
	agents: number;
	runs: RunPlan[];
	outbox: EntryPlan[];
	sync: "none" | "server" | "machine";
}

interface Queue {
	runs: QueuedRun[];
	outbox: Array<EntryPlan & { agentId: MemberId }>;
	syncing: Set<MemberId>;
}

const idle: RunState = {
	status: "queued",
	cancelled: false,
	dispatched: false,
	rerun: false,
	started: false,
	grace: null,
	lease: null,
};
const queued: RunPlan = {
	...idle,
	seq: 2,
	host: "mine",
	runner: "claude-code",
};
const entry: EntryPlan = {
	seq: 1,
	topic: "run.queued",
	handled: false,
	names: "a run still to insert",
};

// An earlier run that the outbox still has to hand over holds its agent's place.
function frontRuns({ runs, outbox }: Queue): QueuedRun[] {
	const open = runs.filter(({ status }) => status !== "finished");
	return [...Map.groupBy(open, ({ agentId }) => agentId)]
		.flatMap(([agentId, line]) => {
			const [front] = line.toSorted((a, b) => a.seq - b.seq);
			const missing = outbox.some(
				(entry) =>
					entry.agentId === agentId &&
					entry.topic === "run.queued" &&
					!entry.handled &&
					entry.names !== "an inserted run" &&
					front !== undefined &&
					entry.seq !== null &&
					entry.seq < front.seq,
			);
			return front === undefined || missing ? [] : [front];
		})
		.sort((a, b) => a.seq - b.seq || runs.indexOf(a) - runs.indexOf(b));
}

function readyForServer(queue: Queue): QueuedRun[] {
	return frontRuns(queue).filter(
		({ agentId, host, status, cancelled }) =>
			(host === "server" || host === "server, was mine") &&
			status === "queued" &&
			!cancelled &&
			!queue.syncing.has(agentId),
	);
}

function readyForMachine(
	queue: Queue,
	runners: Array<RunPlan["runner"]>,
): QueuedRun[] {
	return frontRuns(queue).filter((run) => {
		if (run.host !== "mine" || !runners.includes(run.runner)) return false;
		if (run.cancelled || run.dispatched) return false;
		if (run.grace !== null && run.grace <= 0) return false;
		if (run.status === "waiting") return run.rerun || !run.started;
		return run.status === "queued";
	});
}

async function fill(world: World, plans: AgentPlan[]): Promise<Queue> {
	const queue: Queue = { runs: [], outbox: [], syncing: new Set() };
	await emptyWorld(world);
	await world.store.transaction("runs", async () => {
		for (const plan of plans) {
			for (let copy = 0; copy < plan.agents; copy += 1) {
				await fillAgent(world, queue, plan);
			}
		}
	});
	return queue;
}

async function fillAgent(world: World, queue: Queue, plan: AgentPlan) {
	const { store, room } = world;
	const agentId = newId.member();
	const runs = plan.runs.map((run) => ({ ...run, id: newId.run(), agentId }));
	if (plan.sync !== "none") {
		const workspaceId = await insertWorkspace(world, room, agentId);
		if (plan.sync === "server") {
			await startServerSync(store, room, workspaceId);
			queue.syncing.add(agentId);
		} else {
			await startMachineSync(store, world, workspaceId);
		}
	}
	for (const run of runs) {
		await insertRun(store, world, run);
		await bringTo(store, run.id, run);
	}
	const [first] = runs;
	assert.ok(first);
	await announce(store, world, agentId, plan.outbox, first.id);
	queue.runs.push(...runs);
	queue.outbox.push(...plan.outbox.map((entry) => ({ ...entry, agentId })));
}

function idsOf(runs: ReadonlyArray<{ id: RunId }>) {
	return runs.map(({ id }) => id);
}

function leasedTo(holder: string, run: DurableRunRecord): DurableRunRecord {
	return {
		...run,
		status: "leased",
		leaseHolder: holder,
		leaseEpoch: run.leaseEpoch + 1,
		leaseExpiresAt: leaseEnds,
		dispatchedAt: null,
		updatedAt: at(0),
	};
}

const rarely = fc.integer({ min: 0, max: 7 }).map((n) => n === 0);
const offset = fc.constantFrom(null, null, null, -2, -1, 0, 1);

const runState = fc.record<RunState>({
	status: fc.constantFrom<DurableRunStatus>(
		"queued",
		"waiting",
		"leased",
		"settling",
		"finished",
	),
	cancelled: rarely,
	dispatched: rarely,
	rerun: fc.boolean(),
	started: fc.boolean(),
	grace: offset,
	lease: offset,
});

const runPlan = fc
	.record({
		state: fc.oneof(fc.constant(idle), runState),
		seq: fc.integer({ min: 1, max: 4 }),
		host: fc.constantFrom<Host>(
			"server",
			"server",
			"server, was mine",
			"mine",
			"mine",
			"mine",
			"theirs",
		),
		runner: fc.constantFrom<RunPlan["runner"]>("claude-code", "codex"),
	})
	.map(({ state, ...rest }): RunPlan => ({ ...state, ...rest }));

const entryPlan = fc.record<EntryPlan>({
	seq: fc.constantFrom(null, 1, 2, 3, 4),
	topic: fc.constantFrom<OutboxTopic>(
		"run.queued",
		"run.queued",
		"run.queued",
		"room.events",
	),
	handled: rarely,
	names: fc.constantFrom<EntryPlan["names"]>(
		"no run",
		"a run still to insert",
		"an inserted run",
	),
});

const agentPlan = fc.record<AgentPlan>({
	agents: fc.constantFrom(1, 1, 1, 1, 1, 1, 1, 8),
	runs: fc.array(runPlan, { minLength: 1, maxLength: 3 }),
	outbox: fc.array(entryPlan, { maxLength: 2 }),
	sync: fc.constantFrom<AgentPlan["sync"]>("none", "none", "server", "machine"),
});

function agent(
	run: Partial<RunPlan>,
	rest: Partial<AgentPlan> = {},
): AgentPlan {
	return {
		agents: 1,
		runs: [{ ...queued, ...run }],
		outbox: [],
		sync: "none",
		...rest,
	};
}

function line(host: Host, ...runs: Array<Partial<RunPlan>>): RunPlan[] {
	return runs.map((run) => ({ ...queued, host, ...run }));
}

// A claim looks at eight runs at a time. Eight agents whose front run cannot
// start, each for one reason, must not hide the run queued behind them.
function crowdBefore(
	host: Host,
	run: Partial<RunPlan>,
	rest: Partial<AgentPlan> = {},
): AgentPlan[] {
	return [
		agent({ host, ...run }, { agents: 8, ...rest }),
		agent({ host, seq: 3 }),
	];
}

const crowds: AgentPlan[][] = [
	...(["mine", "server"] as const).flatMap((host) => [
		crowdBefore(host, { cancelled: true }),
		crowdBefore(host, { status: "leased" }),
		crowdBefore(host, { status: "settling" }),
		crowdBefore(host, { status: "waiting", started: true }),
		crowdBefore(host, {}, { outbox: [entry] }),
		crowdBefore(host, {}, { outbox: [{ ...entry, names: "no run" }] }),
		crowdBefore(
			host,
			{},
			{ runs: line(host, { seq: 1, status: "leased" }, {}) },
		),
		crowdBefore(host, {}, { runs: line(host, { status: "leased" }, {}) }),
	]),
	crowdBefore("mine", { host: "theirs" }),
	crowdBefore("mine", { host: "server, was mine" }),
	crowdBefore("mine", { runner: "codex" }),
	crowdBefore("mine", { dispatched: true }),
	crowdBefore("mine", { grace: 0 }),
	crowdBefore("server", { host: "mine", runner: "codex" }),
	crowdBefore("server", {}, { sync: "server" }),
];

const starts: AgentPlan[][] = [
	// More runs are ready than the machine has room for.
	[agent({ host: "mine" }, { agents: 3 })],
	[
		agent({ status: "leased", lease: 0 }),
		agent({ status: "leased", lease: -1 }),
	],
	[agent({ status: "leased", lease: 0 }, { agents: 2 })],
	[
		agent({ status: "waiting", started: true, grace: 0 }),
		agent({ status: "waiting", started: true, grace: -1 }),
	],
	[agent({ status: "waiting", started: true, rerun: true })],
	[agent({ host: "server", dispatched: true })],
	...(["mine", "server"] as const).flatMap((host) => [
		[agent({ host }, { outbox: [{ ...entry, names: "an inserted run" }] })],
		[agent({ host }, { outbox: [{ ...entry, topic: "room.events" }] })],
		[agent({ host }, { outbox: [{ ...entry, handled: true }] })],
		[agent({ host }, { outbox: [{ ...entry, seq: 2 }] })],
		[agent({ host }, { outbox: [{ ...entry, seq: 3 }] })],
		[agent({ host, seq: 3 }), agent({ host, seq: 1 })],
		[agent({}, { runs: line(host, { seq: 3 }, {}) })],
	]),
];

async function checkLists({ store, mine }: World, queue: Queue, limit: number) {
	const open = queue.runs
		.filter(({ status }) => status !== "finished")
		.sort((a, b) => a.seq - b.seq);
	assert.deepEqual(idsOf(await store.unfinishedDurableRuns()), idsOf(open));
	assert.deepEqual(
		idsOf(await store.durableRunsOfMachine(mine)),
		idsOf(open.filter(({ host }) => host === "mine")),
	);
	const lateLeases = open.filter(
		({ status, lease }) => status === "leased" && lease !== null && lease <= 0,
	);
	const listedLeases = await store.expiredLeasedRuns(at(0), limit);
	checkOverdue(
		listedLeases.map(({ id, leaseExpiresAt }) => [id, leaseExpiresAt]),
		new Map(lateLeases.map(({ id, lease }) => [id, at(lease ?? 0)])),
		limit,
	);
	const lateWaits = open.filter(
		({ status, grace }) =>
			(status === "waiting" || status === "queued") &&
			grace !== null &&
			grace <= 0,
	);
	const listedWaits = await store.expiredWaitingRuns(at(0), limit);
	checkOverdue(
		listedWaits.map(({ id, graceDeadline }) => [id, graceDeadline]),
		new Map(lateWaits.map(({ id, grace }) => [id, at(grace ?? 0)])),
		limit,
	);
}

// Runs that were due at the same moment may come in any order.
function checkOverdue(
	listed: Array<[RunId, string | null]>,
	due: Map<RunId, string>,
	limit: number,
) {
	assert.equal(new Map(listed).size, listed.length, "A run is listed twice.");
	assert.deepEqual(
		listed,
		listed.map(([id]) => [id, due.get(id)]),
	);
	assert.deepEqual(
		listed.map(([, moment]) => moment),
		[...due.values()].sort().slice(0, limit),
	);
}

test("PBT: the run lists and claims follow each agent's queue, oldest first", async (t) => {
	const world = await openWorld(t);
	const { store, mine, connection } = world;
	const claim = {
		machineId: mine,
		connectionId: connection as string,
		nowIso: at(0),
		leaseExpiresAtIso: leaseEnds,
	};

	async function claimForMachine(
		queue: Queue,
		readyRunners: Array<RunPlan["runner"]>,
		limit: number,
		byName: boolean,
	) {
		const ready = readyForMachine(queue, readyRunners);
		const peeked = await store.peekClaimableMachineRuns({
			machineId: mine,
			readyRunners,
			limit,
			nowIso: at(0),
		});
		assert.deepEqual(idsOf(peeked), idsOf(ready.slice(0, limit)));
		async function claimNamed(onlyRunId: RunId) {
			return store.claimMachineRuns({
				...claim,
				readyRunners,
				limit,
				onlyRunId,
			});
		}
		const refused = queue.runs.find((run) => !ready.includes(run));
		if (refused) assert.deepEqual(await claimNamed(refused.id), []);
		if (!byName) {
			const leases = await store.claimMachineRuns({
				...claim,
				readyRunners,
				limit,
			});
			assert.deepEqual(
				leases,
				peeked.map((run) => leasedTo(connection, run)),
			);
			return leases;
		}
		for (const run of peeked) {
			assert.deepEqual(await claimNamed(run.id), [leasedTo(connection, run)]);
		}
		return peeked.map((run) => leasedTo(connection, run));
	}

	async function claimForServer(queue: Queue) {
		const [next] = readyForServer(queue);
		const before = next && (await store.durableRun(next.id));
		const lease = await store.claimServerRun("worker-1", at(0), leaseEnds);
		assert.deepEqual(lease, before && leasedTo("worker-1", before));
		return lease === undefined ? [] : [lease];
	}

	await fc.assert(
		fc.asyncProperty(
			fc.array(agentPlan, { minLength: 1, maxLength: 4 }),
			fc.constantFrom<Array<RunPlan["runner"]>>(
				["claude-code"],
				["codex"],
				["claude-code", "codex"],
			),
			fc.integer({ min: 1, max: 4 }),
			fc.boolean(),
			async (plans, runners, limit, byName) => {
				const queue = await fill(world, plans);
				await checkLists(world, queue, limit);
				assert.deepEqual(
					await store.claimMachineRuns({
						...claim,
						connectionId: world.theirConnection,
						readyRunners: runners,
						limit,
					}),
					[],
				);
				for (;;) {
					const leases = [
						...(await claimForMachine(queue, runners, limit, byName)),
						...(await claimForServer(queue)),
					];
					if (leases.length === 0) break;
					for (const lease of leases) {
						assert.deepEqual(await store.durableRun(lease.id), lease);
						await store.settleDurableRun({
							runId: lease.id,
							epoch: lease.leaseEpoch,
							updatedAt: at(1),
						});
						const run = queue.runs.find(({ id }) => id === lease.id);
						assert.ok(run);
						run.status = "finished";
					}
				}
			},
		),
		pbtOptions("runs.store.claims", {
			runs: crowds.length + starts.length + 12,
			examples: [...crowds, ...starts].map((plans) => [
				plans,
				["claude-code"],
				2,
				false,
			]),
		}),
	);
});

interface Meanwhile {
	run: Partial<RunState>;
	sync: "none" | "server" | "machine" | "another room's";
	arrivals: Array<{
		sameAgent: boolean;
		runs: RunPlan[];
		outbox: EntryPlan[];
	}>;
}

function arrives(
	{ runs = [], outbox = [] }: { runs?: RunPlan[]; outbox?: EntryPlan[] },
	sameAgent = true,
): Meanwhile {
	return { run: {}, sync: "none", arrivals: [{ sameAgent, runs, outbox }] };
}

const unchanged: Meanwhile = { run: {}, sync: "none", arrivals: [] };
const earlier: RunPlan = { ...queued, seq: 1, host: "server" };
const singleChanges: Meanwhile[] = [
	unchanged,
	{ ...unchanged, run: { cancelled: true } },
	{ ...unchanged, run: { status: "leased" } },
	{ ...unchanged, run: { status: "finished" } },
	{ ...unchanged, run: { status: "waiting" } },
	{ ...unchanged, sync: "server" },
	{ ...unchanged, sync: "machine" },
	{ ...unchanged, sync: "another room's" },
	arrives({ runs: [earlier] }),
	arrives({ runs: [earlier] }, false),
	arrives({ runs: [{ ...earlier, status: "finished" }] }),
	arrives({ runs: [{ ...earlier, seq: 2 }] }),
	arrives({ outbox: [entry] }),
	arrives({ outbox: [entry] }, false),
	arrives({ outbox: [{ ...entry, seq: 2 }] }),
	arrives({ outbox: [{ ...entry, seq: 3 }] }),
	arrives({ outbox: [{ ...entry, handled: true }] }),
	arrives({ outbox: [{ ...entry, topic: "room.events" }] }),
	arrives({ outbox: [{ ...entry, names: "no run" }] }),
	arrives({ outbox: [{ ...entry, names: "an inserted run" }] }),
];

const meanwhile = fc.record<Meanwhile>({
	run: fc.oneof(fc.constant({}), runState),
	sync: fc.constantFrom<Meanwhile["sync"]>(
		"none",
		"none",
		"server",
		"machine",
		"another room's",
	),
	arrivals: fc.array(
		fc.record({
			sameAgent: fc.boolean(),
			runs: fc.array(runPlan, { maxLength: 2 }),
			outbox: fc.array(entryPlan, { maxLength: 2 }),
		}),
		{ maxLength: 2 },
	),
});

test("PBT: a server claim that waited for the agent's workspace looks at the queue again", async (t) => {
	const world = await openWorld(t);
	const { store, url, room, otherRoom } = world;
	const otherGateway = await openPostgresStore(url);
	t.after(() => otherGateway.close());

	await fc.assert(
		fc.asyncProperty(meanwhile, async (change) => {
			await emptyWorld(world);
			const agentId = newId.member();
			const run: QueuedRun = {
				...queued,
				host: "server",
				id: newId.run(),
				agentId,
			};
			// Another agent's run stays ready, for a claim that loses the first one.
			const next = { ...run, id: newId.run(), agentId: newId.member(), seq: 5 };
			await insertRun(store, world, run);
			await insertRun(store, world, next);
			const workspace = await insertWorkspace(world, room, agentId);
			const elsewhere = await insertWorkspace(world, otherRoom, agentId);
			const queue: Queue = {
				runs: [{ ...run, ...change.run }],
				outbox: [],
				syncing: new Set(change.sync === "server" ? [agentId] : []),
			};
			const claim = await otherGateway.transaction("runs", async () => {
				await startServerSync(
					otherGateway,
					room,
					workspace,
					change.sync === "server",
				);
				const waiting = store.claimServerRun("worker-1", at(0), leaseEnds);
				await eventually(
					() => waitsForLock(world),
					"the claim waits for the workspace",
				);
				await bringTo(otherGateway, run.id, { ...run, ...change.run });
				if (change.sync === "machine") {
					await startMachineSync(otherGateway, world, workspace);
				}
				if (change.sync === "another room's") {
					await startServerSync(otherGateway, otherRoom, elsewhere);
				}
				for (const { sameAgent, runs, outbox } of change.arrivals) {
					const owner = sameAgent ? agentId : newId.member();
					for (const plan of runs) {
						const arrived = { ...plan, id: newId.run(), agentId: owner };
						await insertRun(otherGateway, world, arrived);
						await bringTo(otherGateway, arrived.id, plan);
						queue.runs.push(arrived);
					}
					await announce(otherGateway, world, owner, outbox, run.id);
					queue.outbox.push(
						...outbox.map((plan) => ({ ...plan, agentId: owner })),
					);
				}
				return {
					waiting,
					run: await otherGateway.durableRun(run.id),
					next: await otherGateway.durableRun(next.id),
				};
			});

			const lease = await claim.waiting;
			const [first] = queue.runs;
			assert.ok(first && claim.run && claim.next);
			assert.deepEqual(
				lease,
				leasedTo(
					"worker-1",
					readyForServer(queue).includes(first) ? claim.run : claim.next,
				),
			);
		}),
		pbtOptions("runs.store.server-claim-race", {
			runs: singleChanges.length + 12,
			examples: singleChanges.map((change) => [change]),
		}),
	);
});
