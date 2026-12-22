import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
	type ContextPatch,
	emptyContext,
	type SharedContext,
} from "../../../../packages/contract/src/context.ts";
import {
	type MachineConnectionId,
	newId,
} from "../../../../packages/contract/src/ids.ts";
import type { MachineHeartbeatRequest } from "../../../../packages/contract/src/machine-api.ts";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import { version } from "../../../../packages/contract/src/version.ts";
import {
	checkRows,
	createLegacyStreamSpy,
	type Gateway,
	gateScope,
	interrupted,
	machineName,
	type Outcome,
	once,
	openGateway,
	pullContract,
	running,
	type Scene,
	type Staged,
	streamContract,
} from "../../gateway-testing.ts";
import { at } from "../../run-queue-testing.ts";

type Row = [Partial<Scene>, Outcome<string>];

const dropped: Scene = {
	...running,
	status: "waiting",
	lease: null,
	grace: 5,
	connected: "none",
	seen: -5,
	machineGrace: 5,
};
const stillLeased: Partial<Scene> = { status: "leased", lease: 5, grace: null };
const neverStarted: Partial<Scene> = { started: false, dispatched: false };

const finished = { status: "finished" };
const leaseEnded = { ...finished, leaseExpiresAt: null };
const cancelled = { run: finished, story: ["cancelled"] };
const lost = {
	run: finished,
	story: ["failed: machine-disconnected", "card: timeout"],
};
const neverBack = {
	run: finished,
	story: ["failed: machine-offline", "card: timeout"],
};

async function beat(
	{ coordinator }: Gateway,
	{ machineId, runId }: Staged,
	body: MachineHeartbeatRequest,
) {
	const answer = await coordinator.heartbeatMachine(machineId, body);
	if (answer === undefined) return "unknown machine";
	const { keepRunIds, abortRunIds, replaced, sessionExpired, hurry } = answer;
	assert.equal(answer.leaseTtlMs, coordinator.machineLeaseTtlMs);
	assert.deepEqual(
		[...keepRunIds, ...abortRunIds].filter((id) => id !== runId),
		[],
	);
	return [
		replaced && "replaced",
		sessionExpired && "session expired",
		hurry && "hurry",
		keepRunIds.length > 0 && "keep",
		abortRunIds.length > 0 && "abort",
	]
		.filter(Boolean)
		.join(", ");
}

function registers(
	gateway: Gateway,
	staged: Staged,
	runs: MachineHeartbeatRequest["runs"],
) {
	return beat(gateway, staged, {
		connectionId: staged.sessions.second,
		register: true,
		contractVersion: pullContract,
		programs: readyReport(),
		runs,
	});
}

function connects(
	{ store }: Gateway,
	{ machineId }: Staged,
	connectionId: MachineConnectionId,
) {
	return store.connectMachineSession({
		id: machineId,
		connectionId,
		contractVersion: pullContract,
		at: at(0),
	});
}

function drops({ store }: Gateway, { machineId, sessions }: Staged) {
	return store.disconnectMachineSession({
		id: machineId,
		connectionId: sessions.second,
		at: at(0),
		graceMs: 10_000,
	});
}

const takeovers: Array<
	[string, (gateway: Gateway, staged: Staged) => Promise<unknown>]
> = [
	[
		"replaced",
		(gateway, staged) => connects(gateway, staged, newId.machineConnection()),
	],
	["session expired", drops],
	[
		"unknown machine",
		({ store, ownerId }, { machineId }) =>
			store.revokeMachine(machineId, ownerId, at(0)),
	],
];

function stop({ coordinator, deliveryId }: Gateway, { runId }: Staged) {
	return coordinator.cancelRun(deliveryId, runId);
}

async function claimAgain(
	{ store }: Gateway,
	{ machineId, sessions, runId }: Staged,
) {
	const claimed = await store.claimMachineRuns({
		machineId,
		connectionId: sessions.second,
		readyRunners: ["claude-code"],
		limit: 1,
		onlyRunId: runId,
		nowIso: at(0),
		leaseExpiresAtIso: at(5),
	});
	assert.equal(claimed.length, 1);
}

test("a returning machine keeps the runs it still has and aborts the others", async (t) => {
	const gateway = await openGateway(t);
	const kept = {
		status: "leased",
		leaseHolder: "second",
		leaseExpiresAt: 4.5,
		graceSince: null,
		graceDeadline: null,
	};
	const aborted: Row[] = [
		[{ status: "finished" }, { answer: "abort" }],
		[{ cancelled: true }, { answer: "abort", ...cancelled }],
	];

	await t.test("it still runs the agent", async () => {
		function call(epoch: number) {
			return (staged: Staged) =>
				registers(gateway, staged, [
					{ runId: staged.runId, epoch, phase: "alive" },
				]);
		}
		const story = ["run.recovering", "resumes after 51"];
		await checkRows<string>(
			gateway,
			dropped,
			[
				[{}, { answer: "keep", run: kept, story }],
				[
					{ rerun: true },
					{ answer: "keep", run: { ...kept, reranPending: false }, story },
				],
				[
					{ grace: null, seen: -7 },
					{
						answer: "keep",
						run: {
							status: "leased",
							leaseHolder: "second",
							leaseExpiresAt: 4.5,
						},
						story: ["run.recovering", "resumes after 7"],
					},
				],
				[
					stillLeased,
					{
						answer: "keep",
						run: { leaseHolder: "second", leaseExpiresAt: 4.5 },
					},
				],
				...aborted,
			],
			call(1),
		);
		await checkRows<string>(
			gateway,
			dropped,
			[
				[{}, { answer: "abort" }],
				// This database never handed out the lease that the machine names.
				[{ epoch: 0 }, { answer: "keep", run: kept, story }],
			],
			call(3),
		);
	});

	await t.test("the agent ended and its result is on the way", async () => {
		const settling = {
			status: "settling",
			leaseHolder: "second",
			leaseExpiresAt: 4.5,
		};
		function call(register: boolean) {
			return (staged: Staged) =>
				beat(gateway, staged, {
					connectionId: staged.sessions.second,
					register,
					runs: [{ runId: staged.runId, epoch: 1, phase: "exited" }],
				});
		}
		await checkRows<string>(
			gateway,
			dropped,
			[
				[{ machineGrace: 8 }, { answer: "keep", run: settling }],
				[
					{ rerun: true },
					{ answer: "keep", run: { ...settling, reranPending: false } },
				],
				[
					{ grace: null, machineGrace: 8 },
					{ answer: "keep", run: { ...settling, graceDeadline: 8 } },
				],
				[
					{ grace: null, machineGrace: null },
					{ answer: "keep", run: { ...settling, graceDeadline: 10 } },
				],
				...aborted,
			],
			call(true),
		);
		await checkRows<string>(
			gateway,
			{ ...running, connected: "second", machineGrace: 8 },
			[
				[{}, { answer: "keep", run: { ...settling, graceDeadline: 8 } }],
				[{ machineGrace: null }, { answer: "keep", run: settling }],
				// An older drop of this machine must not end a run of this session.
				[
					{ holder: "second" },
					{ answer: "keep", run: { status: "settling", leaseExpiresAt: 4.5 } },
				],
				[
					{ holder: "second", status: "settling", grace: 3 },
					{ answer: "keep", run: { leaseExpiresAt: 4.5 } },
				],
			],
			call(false),
		);
	});

	await t.test("the run is not one of its own", async () => {
		const staged = await gateway.stage(dropped);
		const elsewhere = await gateway.stage(dropped);
		for (const runId of [newId.run(), elsewhere.runId]) {
			const answer = await gateway.coordinator.heartbeatMachine(
				staged.machineId,
				{
					connectionId: staged.sessions.second,
					register: true,
					runs: [{ runId, epoch: 1, phase: "alive" }],
				},
			);
			assert.deepEqual(answer?.abortRunIds, [runId]);
			assert.deepEqual(answer.keepRunIds, []);
		}
		assert.deepEqual(await elsewhere.changes(), { run: {}, story: [] });
	});

	for (const phase of ["alive", "exited"] as const) {
		await t.test(`something else happens first, ${phase}`, async () => {
			function call(meanwhile: (typeof takeovers)[number][1], epoch = 1) {
				return (staged: Staged) =>
					interrupted(
						"renewDurableRunLease",
						() => meanwhile(gateway, staged),
						() =>
							registers(gateway, staged, [
								{ runId: staged.runId, epoch, phase },
							]),
					);
			}
			for (const [answer, happens] of takeovers) {
				await checkRows(gateway, dropped, [[{}, { answer }]], call(happens));
			}
			const stopped = {
				answer: "abort",
				run: { ...finished, cancelRequested: true },
				story: ["cancelled"],
			};
			await checkRows(gateway, dropped, [[{}, stopped]], call(stop));
			await checkRows(
				gateway,
				dropped,
				[[{}, { answer: "abort", run: finished, story: ["succeeded"] }]],
				call(({ coordinator }, { machineId, runId }) =>
					coordinator.finishMachineRun(machineId, runId, {
						kind: "replied",
						reply: "Done.",
						epoch: 1,
					}),
				),
			);
			// The machine is back before the gateway looks, so its agent lives on.
			await checkRows(gateway, dropped, [[{}, { answer: "" }]], (staged) =>
				gateScope.run(
					{
						beforeStore: {
							renewDurableRunLease: async () => {
								await drops(gateway, staged);
							},
						},
						afterStore: {
							renewDurableRunLease: async () => {
								await connects(gateway, staged, staged.sessions.second);
							},
						},
					},
					() =>
						registers(gateway, staged, [
							{ runId: staged.runId, epoch: 1, phase },
						]),
				),
			);
			const again = { ...dropped, dispatched: false, rerun: true };
			const claimed = {
				status: "leased",
				leaseHolder: "second",
				leaseEpoch: 2,
				leaseExpiresAt: 5,
			};
			await checkRows(
				gateway,
				again,
				[[{}, { answer: "abort", run: claimed }]],
				call(claimAgain),
			);
			// A machine that was sent the run without an epoch reports 0.
			await checkRows(
				gateway,
				{ ...again, epoch: 0 },
				[[{}, { answer: "abort", run: { ...claimed, leaseEpoch: 1 } }]],
				call(claimAgain, 0),
			);
			await checkRows(
				gateway,
				again,
				[
					[
						{},
						{
							...stopped,
							run: { ...stopped.run, leaseHolder: "second", leaseEpoch: 2 },
						},
					],
				],
				call(async (...scene) => {
					await claimAgain(...scene);
					await gateway.store.requestDurableRunCancel(scene[1].runId, at(0));
				}),
			);
		});
	}
});

// An old machine, which holds a stream, counts a missing grace from now.
function forgotten(isStream: boolean): Row[] {
	const answer = isStream ? "taken" : "";
	const unsent: Partial<Scene> = { dispatched: false };
	const waitsAgain = { leaseHolder: "second", reranPending: true };
	const [since, until] = isStream ? [0, 10] : [-4, 6];
	const rerun = {
		...waitsAgain,
		status: "waiting",
		leaseExpiresAt: null,
	};
	return [
		[{ status: "finished" }, { answer }],
		[{ cancelled: true }, { answer, ...cancelled }],
		[
			{ status: "settling", cancelled: true },
			{ answer, ...cancelled },
		],
		// It may have run already, so it never runs again.
		[{}, { answer, ...lost }],
		[stillLeased, { answer, ...lost, run: leaseEnded }],
		[unsent, { answer, run: waitsAgain }],
		[
			{ ...unsent, ...stillLeased, seen: -4 },
			{
				answer,
				run: { ...rerun, graceSince: since, graceDeadline: until },
			},
		],
		[
			{ ...unsent, ...stillLeased, seen: -10 },
			isStream
				? { answer, run: { ...rerun, graceSince: 0, graceDeadline: 10 } }
				: { answer, ...lost, run: leaseEnded },
		],
		[neverStarted, { answer }],
		[{ ...neverStarted, status: "queued", grace: null }, { answer }],
		[
			{ ...neverStarted, grace: 0 },
			{ answer, ...neverBack },
		],
		[
			{ ...neverStarted, status: "queued", grace: 0 },
			{ answer, ...neverBack },
		],
		[
			{ ...unsent, grace: 0 },
			{ answer, ...lost },
		],
		[
			{ status: "settling", grace: 0 },
			{ answer, ...lost },
		],
		[{ status: "settling", grace: 1 }, { answer }],
		[{ status: "settling", grace: null, lease: 5 }, { answer }],
		[{ ...stillLeased, holder: "second", sentAt: -1 }, { answer }],
		[
			{ ...unsent, holder: "second", grace: 0 },
			isStream ? { answer } : { answer, ...lost },
		],
	];
}

async function checkForgotten(
	t: TestContext,
	gateway: Gateway,
	base: Scene,
	isStream: boolean,
	call: (staged: Staged) => Promise<string>,
) {
	await t.test("nothing else happens", () =>
		checkRows(gateway, base, forgotten(isStream), call),
	);
	await t.test("something else happens first", async () => {
		const unsent = { ...base, dispatched: false };
		for (const [answer, happens] of takeovers) {
			await checkRows(
				gateway,
				unsent,
				[[{}, { answer: isStream ? "refused" : answer }]],
				(staged) =>
					interrupted(
						"renewDurableRunLease",
						() => happens(gateway, staged),
						() => call(staged),
					),
			);
		}
		const stopped = {
			answer: isStream ? "taken" : "",
			run: { ...finished, cancelRequested: true },
			story: ["cancelled"],
		};
		// An old machine gets a new grace instead.
		const tooLate: Row[] = isStream
			? []
			: [
					[
						{ ...stillLeased, seen: -10 },
						{ ...stopped, run: { ...stopped.run, leaseExpiresAt: null } },
					],
				];
		await checkRows(gateway, unsent, [[{}, stopped]], (staged) =>
			interrupted(
				"renewDurableRunLease",
				() => stop(gateway, staged),
				() => call(staged),
			),
		);
		await checkRows(
			gateway,
			unsent,
			[
				[{ grace: 0 }, stopped],
				[{ ...neverStarted, grace: 0 }, stopped],
				[{ status: "settling", grace: 0 }, stopped],
				[{ dispatched: true }, stopped],
				...tooLate,
			],
			(staged) =>
				interrupted(
					"in the room",
					() => gateway.store.requestDurableRunCancel(staged.runId, at(0)),
					() => call(staged),
				),
		);
	});
}

test("a returning machine that names no run loses what it was sent and gets the rest again", async (t) => {
	const gateway = await openGateway(t);
	await checkForgotten(t, gateway, dropped, false, (staged) =>
		registers(gateway, staged, []),
	);
});

test("an old machine that reports its programs loses what it was sent and gets the rest again", async (t) => {
	const gateway = await openGateway(t);
	async function reports({ machineId, sessions }: Staged) {
		const isTaken = await gateway.coordinator.reportLegacyPrograms(
			machineId,
			sessions.second,
			readyReport(),
		);
		return isTaken ? "taken" : "refused";
	}
	const streaming: Scene = {
		...dropped,
		connected: "second",
		contract: streamContract,
		reported: false,
	};
	await checkForgotten(t, gateway, streaming, true, reports);
	await t.test("a session that is not the current one changes nothing", () =>
		checkRows(
			gateway,
			{ ...streaming, connected: "first" },
			[[{ cancelled: true }, { answer: "refused" }]],
			reports,
		),
	);
});

test("a heartbeat settles a sent job only when the machine had time to name it", async (t) => {
	const gateway = await openGateway(t);
	function call(body: Partial<MachineHeartbeatRequest>) {
		return (staged: Staged) =>
			beat(gateway, staged, {
				connectionId: staged.sessions.first,
				runs: [],
				...body,
			});
	}
	for (const phase of ["alive", "exited"] as const) {
		const status = phase === "exited" ? { status: "settling" } : {};
		await checkRows<string>(
			gateway,
			running,
			[
				[
					{ sentAt: -3 },
					{ answer: "keep", run: { ...status, leaseExpiresAt: 4.5 } },
				],
			],
			(staged) =>
				call({ runs: [{ runId: staged.runId, epoch: 1, phase }] })(staged),
		);
	}
	await checkRows<string>(
		gateway,
		running,
		[
			[{ sentAt: -3 }, { answer: "", ...lost, run: leaseEnded }],
			[{ sentAt: -2.9 }, { answer: "" }],
			[{ sentAt: -3, contract: streamContract }, { answer: "" }],
			[{ dispatched: false }, { answer: "" }],
			[{ sentAt: -3, started: false }, { answer: "" }],
			[{ sentAt: -3, status: "settling" }, { answer: "" }],
			[{ sentAt: -3, holder: "second" }, { answer: "" }],
		],
		call({}),
	);
	await checkRows<string>(
		gateway,
		running,
		[
			[
				{ sentAt: -1, holder: "second" },
				{ answer: "", ...lost, run: leaseEnded },
			],
			[{ sentAt: -1 }, { answer: "" }],
		],
		call({ programs: readyReport() }),
	);
});

test("an old machine claims the runs it still has on its new stream", async (t) => {
	const gateway = await openGateway(t);
	const streaming: Scene = {
		...dropped,
		connected: "second",
		contract: streamContract,
		reported: false,
		machineGrace: 8,
	};

	function claims(phase: "alive" | "exited") {
		return async ({ machineId, sessions, runId }: Staged) => {
			const kept = await gateway.coordinator.claimLegacyHeld(
				machineId,
				sessions.second,
				[
					{ runId: newId.run(), phase },
					{ runId, phase },
				],
			);
			if (kept === undefined) return "refused";
			assert.deepEqual(
				kept.filter((id) => id !== runId),
				[],
			);
			return kept.length > 0 ? "kept" : "dropped";
		};
	}
	const refused: Row[] = [
		[{ status: "finished" }, { answer: "dropped" }],
		[{ cancelled: true }, { answer: "dropped" }],
		[{ connected: "first" }, { answer: "refused" }],
		[{ connected: "none" }, { answer: "refused" }],
		[{ connected: "revoked" }, { answer: "refused" }],
	];

	await t.test("it still runs the agent", () => {
		const run = {
			status: "leased",
			leaseHolder: "second",
			leaseExpiresAt: 75,
		};
		const noGrace = { graceSince: null, graceDeadline: null };
		return checkRows<string>(
			gateway,
			streaming,
			[
				[
					{},
					{
						answer: "kept",
						run: { ...run, ...noGrace },
						story: ["run.recovering", "resumes after 51"],
					},
				],
				[
					{ grace: null },
					{
						answer: "kept",
						run,
						story: ["run.recovering", "resumes after 0"],
					},
				],
				[
					stillLeased,
					{
						answer: "kept",
						run: { leaseHolder: "second", leaseExpiresAt: 75 },
					},
				],
				[
					{ status: "settling", rerun: true },
					{
						answer: "kept",
						run: { ...run, ...noGrace, reranPending: false },
					},
				],
				...refused,
			],
			claims("alive"),
		);
	});

	await t.test("the agent ended and its result is on the way", () => {
		const run = { status: "settling", leaseHolder: "second" };
		return checkRows<string>(
			gateway,
			streaming,
			[
				[{}, { answer: "kept", run }],
				[
					{ grace: null },
					{
						answer: "kept",
						run: { ...run, graceSince: 0, graceDeadline: 8 },
					},
				],
				[
					{ ...stillLeased, machineGrace: null },
					{
						answer: "kept",
						run: {
							...run,
							leaseExpiresAt: null,
							graceSince: 0,
							graceDeadline: 10,
						},
					},
				],
				...refused,
			],
			claims("exited"),
		);
	});

	await t.test("the session ends before its claim starts", async () => {
		for (const [, happens] of takeovers) {
			await checkRows(
				gateway,
				streaming,
				[[{}, { answer: undefined }]],
				(staged) =>
					interrupted(
						"heartbeatMachine",
						() => happens(gateway, staged),
						() =>
							gateway.coordinator.claimLegacyHeld(
								staged.machineId,
								staged.sessions.second,
								[],
							),
					),
			);
		}
	});

	await t.test("something else happens first", async () => {
		for (const phase of ["alive", "exited"] as const) {
			for (const [, happens] of takeovers) {
				await checkRows(
					gateway,
					streaming,
					[[{}, { answer: "refused" }]],
					(staged) =>
						interrupted(
							"renewDurableRunLease",
							() => happens(gateway, staged),
							() => claims(phase)(staged),
						),
				);
			}
			await checkRows(
				gateway,
				streaming,
				[
					[
						{},
						{
							answer: "dropped",
							run: { ...finished, cancelRequested: true },
							story: ["cancelled"],
						},
					],
				],
				(staged) =>
					interrupted(
						"renewDurableRunLease",
						() => stop(gateway, staged),
						() => claims(phase)(staged),
					),
			);
		}
	});
});

test("a run says it has seen what its machine was told last", async (t) => {
	const gateway = await openGateway(t);
	const { store, coordinator, rooms, deliveryId, quiet } = gateway;
	const goal = "A newer goal";
	const news: SharedContext = {
		goal,
		constraints: ["No new dependency"],
		decisions: ["Postgres stays"],
		openQuestions: ["Who reviews it?"],
		focus: "The queue",
		summary: "Half of it is done.",
	};
	const patches: ContextPatch[] = [
		...(["goal", "focus", "summary"] as const).map((field) => {
			return { op: "set", field, value: news[field] } as const;
		}),
		...(["constraints", "decisions", "openQuestions"] as const).map((field) => {
			return { op: "set-list", field, value: news[field] } as const;
		}),
	];
	for (const isClaimLate of [false, true]) {
		const { runId, machineId, sessions } = await gateway.stage({
			...dropped,
			connected: "second",
			contract: streamContract,
			dispatched: false,
			rerun: true,
		});
		const { connection, events } = createLegacyStreamSpy();
		await coordinator.connectLegacyStream(
			machineId,
			machineName,
			sessions.second,
			connection,
			version(streamContract),
		);
		await rooms.withRoom(deliveryId, async (room) => {
			const author = room.state().members.find(({ kind }) => kind === "human");
			assert.ok(author);
			await room.append([
				{ kind: "context.patched", authorId: author.id, patches },
			]);
		});
		const claim = once(() =>
			coordinator.claimLegacyHeld(machineId, sessions.second, [
				{ runId, phase: "alive" },
			]),
		);
		await gateScope.run(
			isClaimLate ? { afterStore: { claimMachineRuns: claim } } : {},
			() =>
				coordinator.reportLegacyPrograms(
					machineId,
					sessions.second,
					readyReport(),
				),
		);
		await quiet();
		const job = events.find((event) => event.kind === "job")?.job;
		const run = await store.durableRun(runId);
		const isTold = `${job?.systemPrompt}${job?.prompt}`.includes(goal);
		if (!isClaimLate) {
			assert.ok(isTold);
			assert.equal(run?.fullRestarts, 1);
		}
		assert.deepEqual(
			{ isClaimLate, seen: run?.seenContext },
			{ isClaimLate, seen: isTold ? news : emptyContext },
		);
	}
});
