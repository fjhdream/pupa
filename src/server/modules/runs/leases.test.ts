import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyContext } from "../../../../packages/contract/src/context.ts";
import {
	type MachineConnectionId,
	newId,
	type RunId,
} from "../../../../packages/contract/src/ids.ts";
import {
	at,
	bringTo,
	connectMachine,
	connectNewMachine,
	firstJob,
	insertRun,
	openWorld,
	type RunState,
	type World,
} from "../../run-queue-testing.ts";
import type { Store } from "../../store.ts";
import type { DurableRunRecord, DurableRunStatus } from "./rows.ts";

type Session = "first" | "second" | "their machine's";

// The machine's first session claimed the run, so its lease epoch is 1.
interface Scene extends RunState {
	holder: Session;
	connected: "first" | "second" | "none" | "none, revoked";
	caller: Session;
	epoch: number;
}

const held: Scene = {
	status: "leased",
	cancelled: false,
	dispatched: false,
	rerun: false,
	started: false,
	restarted: false,
	grace: null,
	lease: 5,
	holder: "first",
	connected: "first",
	caller: "first",
	epoch: 1,
};

interface Caller {
	runId: RunId;
	epoch: number;
	connectionId: MachineConnectionId;
}

interface Operation {
	name: string;
	// Otherwise it only says whether it changed the run.
	returnsRun?: boolean;
	base?: Partial<Scene>;
	call(store: Store, caller: Caller): Promise<boolean | DurableRunRecord>;
	accepts: Array<[Partial<Scene>, Partial<DurableRunRecord>]>;
	refuses: Array<Partial<Scene>>;
}

const now = at(0);
const leaseEnds = at(30);
const newContext = { ...emptyContext, goal: "A newer goal" };
const newJob = { ...firstJob, prompt: "Second prompt" };

const staleEpoch: Array<Partial<Scene>> = [{ epoch: 0 }, { epoch: 2 }];
const lostSession: Array<Partial<Scene>> = [
	{ connected: "second" },
	{ connected: "none" },
	{ connected: "none, revoked" },
	{ holder: "their machine's", caller: "their machine's" },
];
const cancelled: Partial<Scene> = { cancelled: true };

function anyStatusBut(...allowed: DurableRunStatus[]) {
	const all = ["queued", "leased", "waiting", "settling", "finished"] as const;
	return all
		.filter((status) => !allowed.includes(status))
		.map((status) => ({ status }));
}

function start(input: Partial<Parameters<Store["updateDurableRunStart"]>[0]>) {
	return {
		startedAt: now,
		seenContext: newContext,
		job: newJob,
		updatedAt: now,
		...input,
	};
}

const sent = { dispatchedAt: now, leaseExpiresAt: leaseEnds };
const settled = { status: "finished", leaseExpiresAt: null } as const;

async function settle(
	store: Store,
	input: Omit<Parameters<Store["settleDurableRun"]>[0], "updatedAt">,
) {
	const run = await store.settleDurableRun({ ...input, updatedAt: now });
	return run === "fenced" ? false : run;
}

const operations: Operation[] = [
	{
		name: "a machine starts a job",
		call: (store, caller) =>
			store.updateDurableRunStart({ ...caller, ...start({}) }),
		accepts: [
			[{}, { startedAt: now, seenContext: newContext, job: newJob }],
			[
				{ started: true, grace: 5 },
				{ job: newJob, graceSince: null, graceDeadline: null },
			],
			[
				{ started: true, rerun: true },
				{
					seenContext: newContext,
					job: newJob,
					reranPending: false,
					nextBatch: 0,
				},
			],
		],
		refuses: [
			...staleEpoch,
			{ holder: "second" },
			...lostSession,
			...anyStatusBut("leased"),
			cancelled,
		],
	},
	{
		name: "a machine starts a job again with the room as it is now",
		base: { started: true, grace: 5 },
		call: (store, caller) =>
			store.updateDurableRunStart({
				...caller,
				...start({ overwriteSeenContext: true, preserveGrace: true }),
			}),
		accepts: [[{}, { seenContext: newContext, job: newJob }]],
		refuses: [
			...staleEpoch,
			{ holder: "second" },
			...lostSession,
			...anyStatusBut("leased"),
			cancelled,
		],
	},
	{
		name: "a server worker starts a run",
		call: (store, { runId, epoch }) =>
			store.updateDurableRunStart({
				runId,
				epoch,
				...start({ job: undefined }),
			}),
		accepts: [
			[{}, { startedAt: now, seenContext: newContext }],
			[{ started: true }, {}],
		],
		refuses: [...staleEpoch, ...anyStatusBut("leased"), cancelled],
	},
	{
		name: "a restarted server marks an adopted run as started",
		call: (store, { runId, epoch }) =>
			store.updateDurableRunStart({
				runId,
				epoch,
				...start({ preserveGrace: true }),
			}),
		accepts: anyStatusBut("finished").map((scene) => [
			{ ...scene, cancelled: true, grace: 5 },
			{ startedAt: now, seenContext: newContext, job: newJob },
		]),
		refuses: [...staleEpoch, { status: "finished" }],
	},
	{
		name: "a machine is sent a job",
		call: (store, caller) => send(store, caller, false),
		accepts: [
			[{}, sent],
			[{ restarted: true }, sent],
			[{ grace: 5 }, { ...sent, graceSince: null, graceDeadline: null }],
		],
		refuses: [
			...staleEpoch,
			{ holder: "second" },
			...lostSession,
			...anyStatusBut("leased"),
			cancelled,
		],
	},
	{
		name: "a machine is sent a job that starts over",
		base: { dispatched: true },
		call: (store, caller) => send(store, caller, true),
		accepts: [
			[{}, { dispatchedAt: null, leaseExpiresAt: leaseEnds, fullRestarts: 1 }],
		],
		refuses: [...staleEpoch, { restarted: true }, cancelled],
	},
	{
		name: "a session renews its lease",
		returnsRun: true,
		call: (store, { runId, epoch, connectionId }) =>
			renew(store, {
				runId,
				epoch,
				leaseExpiresAt: leaseEnds,
				expectedLeaseHolder: connectionId,
				requireConnectionId: connectionId,
			}),
		accepts: [
			...anyStatusBut("finished").map((scene): Operation["accepts"][number] => [
				{ ...scene, cancelled: true, dispatched: true, grace: 5 },
				{ leaseExpiresAt: leaseEnds },
			]),
		],
		refuses: [
			...staleEpoch,
			{ holder: "second" },
			...lostSession,
			{ status: "finished" },
		],
	},
	{
		name: "an overdue lease becomes a wait",
		returnsRun: true,
		base: { lease: -1 },
		call: (store, { runId, epoch }) =>
			renew(store, {
				runId,
				epoch,
				ifLeaseExpiredAt: now,
				status: "waiting",
				leaseExpiresAt: null,
				graceSince: now,
				graceDeadline: leaseEnds,
			}),
		accepts: [{}, { lease: 0 }].map((scene) => [
			scene,
			{
				status: "waiting",
				leaseExpiresAt: null,
				graceSince: now,
				graceDeadline: leaseEnds,
			},
		]),
		refuses: [
			...staleEpoch,
			{ lease: 1 },
			{ lease: null },
			...anyStatusBut("leased"),
		],
	},
	{
		name: "an unsent wait goes back to the queue",
		returnsRun: true,
		base: { status: "waiting", grace: 5 },
		call: (store, { runId, epoch }) =>
			renew(store, {
				runId,
				epoch,
				expectedStatus: "waiting",
				requireUndispatched: true,
				status: "queued",
				leaseHolder: "adopted",
				leaseExpiresAt: null,
				reranPending: true,
				graceSince: null,
				graceDeadline: null,
				dispatchedAt: now,
				fullRestarts: 1,
			}),
		accepts: [
			[
				{},
				{
					status: "queued",
					leaseHolder: "adopted",
					leaseExpiresAt: null,
					reranPending: true,
					graceSince: null,
					graceDeadline: null,
					dispatchedAt: now,
					fullRestarts: 1,
				},
			],
		],
		refuses: [...staleEpoch, { dispatched: true }, ...anyStatusBut("waiting")],
	},
	{
		name: "a session gives back a job it never sent",
		base: { started: true },
		call: (store, caller) =>
			store.releaseDroppedMachineRun({ ...caller, updatedAt: now }),
		accepts: [{}, { connected: "second" } as const].map((scene) => [
			scene,
			{
				status: "queued",
				leaseHolder: null,
				leaseExpiresAt: null,
				startedAt: null,
				job: undefined,
			},
		]),
		refuses: [
			...staleEpoch,
			{ holder: "second" },
			{ dispatched: true },
			{ restarted: true },
			...anyStatusBut("leased"),
		],
	},
	{
		name: "a person cancels a run",
		returnsRun: true,
		call: async (store, { runId }) =>
			(await store.requestDurableRunCancel(runId, now)) ?? false,
		accepts: anyStatusBut("finished").map((scene) => [
			scene,
			{ cancelRequested: true },
		]),
		refuses: [{ status: "finished" }],
	},
	{
		name: "a run settles with its result",
		returnsRun: true,
		call: (store, { runId, epoch }) =>
			settle(store, {
				runId,
				epoch,
				requireUncancelled: true,
				requireNotReranPending: true,
			}),
		accepts: anyStatusBut("finished").map((scene) => [scene, settled]),
		refuses: [
			...staleEpoch,
			cancelled,
			{ rerun: true },
			{ status: "finished" },
		],
	},
	{
		name: "a sent run settles when its machine no longer names it",
		returnsRun: true,
		base: { dispatched: true },
		call: (store, { runId, epoch, connectionId }) =>
			settle(store, {
				runId,
				epoch,
				ifExpired: { kind: "omitted", connectionId },
			}),
		accepts: [
			[{}, settled],
			[{ status: "waiting", holder: "second" }, settled],
		],
		refuses: [
			...staleEpoch,
			{ dispatched: false },
			...lostSession,
			...anyStatusBut("leased", "waiting"),
		],
	},
	{
		name: "a run settles once its lease is overdue",
		returnsRun: true,
		base: { lease: -1 },
		call: (store, { runId, epoch }) =>
			settle(store, { runId, epoch, ifExpired: { kind: "lease", at: now } }),
		accepts: [
			[{}, settled],
			[{ lease: 0 }, settled],
		],
		refuses: [
			...staleEpoch,
			{ lease: 1 },
			{ lease: null },
			...anyStatusBut("leased"),
		],
	},
	{
		name: "a run that waits settles once its grace is over",
		returnsRun: true,
		base: { status: "waiting", grace: -1 },
		call: (store, { runId, epoch }) =>
			settle(store, { runId, epoch, ifExpired: { kind: "grace", at: now } }),
		accepts: [
			[{}, settled],
			[{ grace: 0 }, settled],
			[{ status: "queued" }, settled],
		],
		refuses: [
			...staleEpoch,
			{ grace: 1 },
			{ grace: null },
			...anyStatusBut("waiting", "queued"),
		],
	},
	{
		name: "a settling run settles once its grace or its lease is over",
		returnsRun: true,
		base: { status: "settling", grace: -1 },
		call: (store, { runId, epoch }) =>
			settle(store, { runId, epoch, ifExpired: { kind: "settling", at: now } }),
		accepts: [
			[{}, settled],
			[{ grace: 0 }, settled],
			[{ grace: null, lease: -1 }, settled],
			[{ grace: null, lease: 0 }, settled],
		],
		refuses: [
			...staleEpoch,
			{ grace: 1, lease: -1 },
			{ grace: null, lease: 1 },
			{ grace: null, lease: null },
			...anyStatusBut("settling"),
		],
	},
];

async function send(
	store: Store,
	{ runId, epoch, connectionId }: Caller,
	restarting: boolean,
) {
	const accepted = await store.markMachineRunsDispatched({
		runs: [{ runId, epoch, restarting }],
		connectionId,
		dispatchedAt: now,
		leaseExpiresAt: leaseEnds,
	});
	return accepted.has(runId);
}

async function renew(
	store: Store,
	input: Omit<Parameters<Store["renewDurableRunLease"]>[0], "updatedAt">,
) {
	return (
		(await store.renewDurableRunLease({ ...input, updatedAt: now })) ?? false
	);
}

// The twin differs from the run only in its ID and agent, so a write that
// misses its run reaches the twin.
async function stage(world: World, scene: Scene) {
	const { store, ownerId } = world;
	const machine = await connectNewMachine(store, ownerId);
	const sessions = {
		first: machine.connection,
		second: newId.machineConnection(),
		"their machine's": world.theirConnection,
	};
	const [runId, twinId] = [newId.run(), newId.run()];
	for (const id of [runId, twinId]) {
		await insertRun(
			store,
			{ ...world, mine: machine.id },
			{
				...scene,
				id,
				agentId: newId.member(),
				seq: 1,
				host: "mine",
				runner: "claude-code",
			},
		);
		const [lease] = await store.claimMachineRuns({
			machineId: machine.id,
			connectionId: sessions.first,
			readyRunners: ["claude-code"],
			limit: 1,
			onlyRunId: id,
			nowIso: at(-55),
			leaseExpiresAtIso: at(5),
		});
		assert.equal(lease?.leaseEpoch, 1);
		const holder = sessions[scene.holder];
		await bringTo(store, id, scene, { epoch: 1, holder });
	}
	if (scene.connected === "second") {
		await connectMachine(store, machine.id, sessions.second);
	} else if (scene.connected === "none") {
		await store.disconnectMachineSession({
			id: machine.id,
			connectionId: sessions.first,
			at: at(-40),
			graceMs: 10_000,
		});
	} else if (scene.connected === "none, revoked") {
		await store.revokeMachine(machine.id, ownerId, at(-40));
	}
	const caller = {
		runId,
		epoch: scene.epoch,
		connectionId: sessions[scene.caller],
	};
	return { caller, twinId };
}

test("a run changes only for a caller whose lease, session and moment are right", async (t) => {
	const world = await openWorld(t);
	const { store } = world;

	async function check(
		{ base, call, returnsRun = false }: Operation,
		differs: Partial<Scene>,
		changes?: Partial<DurableRunRecord>,
	) {
		const scene = { ...held, ...base, ...differs };
		const { caller, twinId } = await stage(world, scene);
		const before = await store.durableRun(caller.runId);
		const twin = await store.durableRun(twinId);
		assert.ok(before);
		const result = await call(store, caller);
		const after = changes ? { ...before, ...changes, updatedAt: now } : before;
		assert.deepEqual(
			{
				differs,
				result,
				run: await store.durableRun(caller.runId),
				twin: await store.durableRun(twinId),
			},
			{
				differs,
				result: changes !== undefined && (returnsRun ? after : true),
				run: after,
				twin,
			},
		);
	}

	for (const operation of operations) {
		await t.test(operation.name, async () => {
			await Promise.all([
				...operation.accepts.map(([differs, changes]) =>
					check(operation, differs, changes),
				),
				...operation.refuses.map((differs) => check(operation, differs)),
			]);
		});
	}
});
