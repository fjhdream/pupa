import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "../../../../packages/contract/src/ids.ts";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import { version } from "../../../../packages/contract/src/version.ts";
import {
	checkRows,
	createLegacyStreamSpy,
	type Gateway,
	interrupted,
	type Moment,
	machineName,
	type Outcome,
	openGateway,
	running,
	type Scene,
	type Session,
	type Staged,
	streamContract,
	whereabouts,
} from "../../gateway-testing.ts";
import { at } from "../../run-queue-testing.ts";

type Row = [Partial<Scene>, Outcome<string>];

async function openStream(
	{ coordinator }: Gateway,
	{ machineId, sessions }: Staged,
	session: Session = "first",
) {
	const { connection, events } = createLegacyStreamSpy();
	const close = await coordinator.connectLegacyStream(
		machineId,
		machineName,
		sessions[session],
		connection,
		version(streamContract),
	);
	return { close, events };
}

test("a session that drops leaves its runs waiting for the machine", async (t) => {
	const gateway = await openGateway(t);
	const answer = "gone until 10";
	const waits = { status: "waiting", leaseExpiresAt: null };
	const grace = { graceSince: 0, graceDeadline: 10 };
	function dropped(keepsOwnGrace: boolean): Row[] {
		return [
			[
				{},
				{ answer, run: { ...waits, ...grace }, story: ["waits from 0 to 10"] },
			],
			[
				{ grace: 5 },
				keepsOwnGrace
					? { answer, run: waits, story: ["waits from -51 to 5"] }
					: {
							answer,
							run: { ...waits, ...grace },
							story: ["waits from 0 to 10"],
						},
			],
			// Its result is on the way, so the room does not call it waiting.
			[
				{ status: "settling" },
				{ answer, run: { leaseExpiresAt: null, ...grace } },
			],
			[
				{ status: "settling", machineGrace: 8 },
				{
					answer: "gone until 8",
					run: { leaseExpiresAt: null, graceSince: 0, graceDeadline: 8 },
				},
			],
			[{ status: "settling", grace: 5 }, { answer }],
			// The grace of an earlier drop is over.
			[
				{ machineGrace: 0 },
				{ answer, run: { ...waits, ...grace }, story: ["waits from 0 to 10"] },
			],
			[{ holder: "second" }, { answer }],
			[{ status: "finished" }, { answer }],
		];
	}

	await t.test("its open pull is hung up", async () => {
		async function hangUp(staged: Staged) {
			const { machineId, sessions } = staged;
			const client = new AbortController();
			const pull = gateway.startPull(machineId, sessions.first, client.signal);
			await pull.waits;
			// The grace still counts from the hang-up.
			await gateway.store.touchMachine(machineId, at(-20));
			client.abort();
			assert.deepEqual((await pull.answer)?.jobs, []);
			return whereabouts(gateway, staged.machineId);
		}
		await checkRows(gateway, running, dropped(true), hangUp);
	});

	await t.test("the gateway closes at the same moment", async () => {
		const [client, closing] = [new AbortController(), new AbortController()];
		const staged = await gateway.stage(running);
		await interrupted(
			"touchMachine",
			async () => {
				closing.abort();
				client.abort();
			},
			() =>
				gateway.coordinator.pullMachineJobs(
					staged.machineId,
					machineName,
					{ connectionId: staged.sessions.first, freeSlots: 1, waitMs: 0 },
					{ signal: client.signal, serverClosing: closing.signal },
				),
		);
		assert.equal(await whereabouts(gateway, staged.machineId), "connected");
		assert.deepEqual(await staged.changes(), { run: {}, story: [] });
	});

	await t.test("its pull is hung up during the first scan", async () => {
		await checkRows(gateway, running, dropped(true).slice(0, 1), (staged) => {
			const client = new AbortController();
			return interrupted(
				"touchMachine",
				async () => client.abort(),
				async () => {
					const { answer: pulled } = gateway.startPull(
						staged.machineId,
						staged.sessions.first,
						client.signal,
					);
					assert.deepEqual((await pulled)?.jobs, []);
					return whereabouts(gateway, staged.machineId);
				},
			);
		});
	});

	await t.test("its last open pull is hung up", async () => {
		const staged = await gateway.stage(running);
		const clients = [new AbortController(), new AbortController()];
		const pulls = clients.map(({ signal }) =>
			gateway.startPull(staged.machineId, staged.sessions.first, signal),
		);
		await Promise.all(pulls.map(({ waits }) => waits));
		clients[0]?.abort();
		await pulls[0]?.answer;
		const third = new AbortController();
		await interrupted(
			"touchMachine",
			async () => third.abort(),
			() =>
				gateway.startPull(staged.machineId, staged.sessions.first, third.signal)
					.answer,
		);
		assert.equal(await whereabouts(gateway, staged.machineId), "connected");
		assert.deepEqual(await staged.changes(), { run: {}, story: [] });
		clients[1]?.abort();
		await pulls[1]?.answer;
		assert.equal(await whereabouts(gateway, staged.machineId), answer);
	});

	await t.test("an old machine's stream closes", async () => {
		await checkRows(
			gateway,
			{ ...running, contract: streamContract },
			dropped(false),
			async (staged) => {
				const { close } = await openStream(gateway, staged);
				await gateway.store.touchMachine(staged.machineId, at(-20));
				await close();
				return whereabouts(gateway, staged.machineId);
			},
		);
	});

	await t.test(
		"another session took over before the stream closed",
		async () => {
			function streams(staged: Staged) {
				return openStream(gateway, staged, "second");
			}
			function pulls({ machineId, sessions }: Staged) {
				return gateway.coordinator.heartbeatMachine(machineId, {
					connectionId: sessions.second,
					register: true,
					runs: [],
				});
			}
			for (const takesOver of [streams, pulls]) {
				await checkRows(
					gateway,
					{ ...running, contract: streamContract },
					[[{ status: "settling" }, { answer: "replaced, connected" }]],
					async (staged) => {
						const { close, events } = await openStream(gateway, staged);
						await takesOver(staged);
						await close();
						const place = await whereabouts(gateway, staged.machineId);
						return [...events.map(({ kind }) => kind), place].join(", ");
					},
				);
			}
		},
	);
});

test("a stream that is still open renews the leases of its own runs", async (t) => {
	const gateway = await openGateway(t);
	await checkRows(
		gateway,
		{ ...running, contract: streamContract, seen: -20 },
		[
			[{}, { answer: 0, run: { leaseExpiresAt: 75 } }],
			[{ holder: "second" }, { answer: 0 }],
			[{ connected: "second" }, { answer: 0 }],
			[{ status: "settling" }, { answer: 0 }],
			[{ status: "waiting", lease: null, grace: 5 }, { answer: 0 }],
		],
		async ({ machineId, sessions }) => {
			await gateway.coordinator.touchLegacyStream(machineId, sessions.first);
			const machine = await gateway.store.machineState(machineId);
			return (Date.parse(machine?.lastSeenAt ?? "") - Date.parse(at(0))) / 1000;
		},
	);
});

test("a revoked machine loses every run it had", async (t) => {
	const gateway = await openGateway(t);
	const { store, coordinator, ownerId, queueRun, storyOf } = gateway;
	const finished = { status: "finished" };
	const ended = { ...finished, leaseExpiresAt: null };
	const story = ["failed: machine-revoked", "card: revoked"];
	await checkRows(
		gateway,
		{ ...running, connected: "revoked" },
		[
			[{}, { answer: undefined, run: ended, story }],
			[
				{ status: "waiting", lease: null, grace: 5 },
				{ answer: undefined, run: finished, story },
			],
			[{ status: "settling" }, { answer: undefined, run: ended, story }],
			[
				{ status: "queued", lease: null, started: false, dispatched: false },
				{ answer: undefined, run: finished, story },
			],
			[
				{ cancelled: true },
				{ answer: undefined, run: ended, story: ["cancelled"] },
			],
			[{ status: "finished" }, { answer: undefined }],
		],
		({ machineId }) => coordinator.revokeMachine(machineId),
	);

	const { runId, machineId } = await gateway.stage(running);
	const runIds = [runId, await queueRun(machineId), await queueRun(machineId)];
	await store.revokeMachine(machineId, ownerId, at(0));
	await coordinator.revokeMachine(machineId);
	const stories = await Promise.all(runIds.map((id) => storyOf(id)));
	assert.deepEqual(
		stories.map((told) => told.filter((line) => line.startsWith("failed"))),
		runIds.map(() => ["failed: machine-revoked"]),
	);
	assert.deepEqual(await store.durableRunsOfMachine(machineId), []);
});

test("a run claimed for a pull that cannot take it is given back or ended", async (t) => {
	const gateway = await openGateway(t);
	const { coordinator, store, ownerId } = gateway;
	const queued: Scene = {
		...running,
		epoch: 0,
		status: "queued",
		lease: null,
		started: false,
		dispatched: false,
	};
	const cutOff: Partial<Scene> = {
		status: "waiting",
		started: true,
		rerun: true,
		grace: 5,
	};

	function pull(
		where: Moment,
		happens: (staged: Staged, client: AbortController) => Promise<unknown>,
	) {
		return (staged: Staged) => {
			const client = new AbortController();
			return interrupted(
				where,
				() => happens(staged, client),
				async () => {
					const answer = await coordinator.pullMachineJobs(
						staged.machineId,
						machineName,
						{ connectionId: staged.sessions.first, freeSlots: 1, waitMs: 0 },
						{ signal: client.signal },
					);
					return answer?.jobs.length;
				},
			);
		};
	}

	const backInQueue = { leaseEpoch: 1 };
	const waitsAgain = { leaseEpoch: 1, leaseHolder: "first" };
	await checkRows(
		gateway,
		queued,
		[
			[{}, { answer: 0 }],
			[cutOff, { answer: 0 }],
		],
		pull("peekClaimableMachineRuns", async (_, client) => client.abort()),
	);
	const givenBack: Array<[Partial<Scene>, Outcome<number | undefined>]> = [
		[{}, { answer: 0, run: backInQueue }],
		[cutOff, { answer: 0, run: waitsAgain }],
		// Without a deadline it would wait forever.
		[
			{ ...cutOff, grace: null },
			{ answer: 0, run: { ...waitsAgain, graceSince: 0, graceDeadline: 10 } },
		],
	];
	await checkRows(
		gateway,
		queued,
		givenBack,
		pull("claimMachineRuns", async (_, client) => client.abort()),
	);
	await checkRows(
		gateway,
		queued,
		givenBack,
		pull("in the room", ({ machineId, sessions }) =>
			store.connectMachineSession({
				id: machineId,
				connectionId: sessions.second,
				contractVersion: running.contract,
				at: at(0),
			}),
		),
	);
	await checkRows(
		gateway,
		queued,
		[
			[
				{},
				{
					answer: 0,
					run: {
						status: "finished",
						leaseEpoch: 1,
						leaseHolder: "first",
						cancelRequested: true,
					},
					story: ["cancelled"],
				},
			],
		],
		pull("in the room", ({ runId }) =>
			store.requestDurableRunCancel(runId, at(0)),
		),
	);
	const prepared = await gateway.stage({ ...queued, ...cutOff });
	const hangUp = pull("updateDurableRunStart", async (_, client) =>
		client.abort(),
	);
	assert.equal(await hangUp(prepared), 0);
	const { run, story } = await prepared.changes();
	const { job: _job, seenContext: _seenContext, ...lease } = run;
	assert.deepEqual({ run: lease, story }, { run: waitsAgain, story: [] });
	await checkRows(
		gateway,
		queued,
		[[{}, { answer: undefined, run: backInQueue }]],
		pull("in the room", ({ machineId }) =>
			store.revokeMachine(machineId, ownerId, at(0)),
		),
	);
});

test("a run whose trigger is gone fails and says so", async (t) => {
	const gateway = await openGateway(t);
	const { machineId, sessions } = await gateway.stage({
		...running,
		status: "finished",
	});
	const runId = await gateway.queueRun(machineId, {
		hasTrigger: false,
	});
	const pulled = await gateway.coordinator.pullMachineJobs(
		machineId,
		machineName,
		{ connectionId: sessions.first, freeSlots: 1, waitMs: 0 },
	);
	assert.deepEqual(pulled?.jobs, []);
	const events = await gateway.store.eventsAfter(gateway.deliveryId, 0);
	const [end] = events.flatMap((event) =>
		event.kind === "run.finished" && event.runId === runId
			? [event.outcome]
			: [],
	);
	assert.ok(end?.kind === "failed" && end.failure.reason === "agent");
	assert.match(end.failure.detail, /missing/);
});

test("a pull takes the syncs of its machine and gives them back when it hangs up", async (t) => {
	const gateway = await openGateway(t);
	const { store, coordinator, deliveryId, startPull } = gateway;
	const idle: Scene = { ...running, status: "finished" };
	const [here, elsewhere] = [
		await gateway.stage(idle),
		await gateway.stage(idle),
	];

	async function addSync(owner: Staged) {
		const workspace = await store.insertWorkspace({
			id: newId.workspace(),
			deliveryId,
			memberId: newId.member(),
			hostKind: "machine",
			machineId: owner.machineId,
			backing: { kind: "remote-desk" },
			syncMode: "manual",
			createdAt: at(-50),
			updatedAt: at(-50),
		});
		const { id } = await store.enqueueWorkspaceSync({
			id: newId.workspaceSync(),
			workspaceId: workspace.id,
			deliveryId,
			machineId: here.machineId,
			direction: "pull",
			requestedBy: null,
			createdAt: at(-50),
		});
		await store.commitWorkspaceManifest({
			id: workspace.id,
			expectedRevision: 0,
			files: [],
			syncedAt: at(-50),
		});
		return { syncId: id, workspaceId: workspace.id };
	}
	function pull(signal?: AbortSignal) {
		return coordinator.pullMachineJobs(
			here.machineId,
			machineName,
			{ connectionId: here.sessions.first, freeSlots: 1, waitMs: 0 },
			{ signal },
		);
	}
	function reconnect() {
		return store.connectMachineSession({
			id: here.machineId,
			connectionId: here.sessions.first,
			contractVersion: running.contract,
			at: at(0),
		});
	}

	const later = new AbortController();
	const hungUpLater = await interrupted(
		"latestRoomArtifacts",
		async () => later.abort(),
		async () => {
			const { machineId, sessions } = here;
			const waiting = startPull(machineId, sessions.first, later.signal);
			await waiting.waits;
			await addSync(here);
			coordinator.kickOutbox();
			return waiting.answer;
		},
	);
	assert.deepEqual(hungUpLater?.syncTasks, []);
	assert.equal(await whereabouts(gateway, here.machineId), "gone until 10");
	await reconnect();
	assert.equal((await pull())?.syncTasks?.length, 1);
	assert.deepEqual((await pull())?.syncTasks, []);

	// Whatever the machine was doing before it registers has to start again.
	await coordinator.heartbeatMachine(here.machineId, {
		connectionId: here.sessions.first,
		register: true,
		programs: readyReport(),
		runs: [],
	});
	assert.equal((await pull())?.syncTasks?.length, 1);

	const [stays, left] = [await addSync(here), await addSync(elsewhere)];
	const client = new AbortController();
	const hungUp = await interrupted(
		"latestRoomArtifacts",
		async () => client.abort(),
		() => pull(client.signal),
	);
	assert.deepEqual(hungUp?.syncTasks, []);
	const refused = await store.workspaceSync(left.syncId);
	assert.equal(refused?.status, "failed");
	assert.ok(refused.errorText);

	await reconnect();
	assert.deepEqual((await pull())?.syncTasks, [
		{
			...stays,
			deliveryId,
			backing: { kind: "remote-desk" },
			direction: "pull",
			remoteRevision: 1,
			artifacts: [],
		},
	]);
});

test("runs that fail together share a recovery card", async (t) => {
	const gateway = await openGateway(t);
	const { coordinator, store, deliveryId, ownerId, queueRun } = gateway;
	const idle: Scene = { ...running, status: "finished" };
	const ways: Array<[string, Scene, (staged: Staged) => Promise<unknown>]> = [
		[
			"revoked",
			idle,
			async ({ machineId }) => {
				await store.revokeMachine(machineId, ownerId, at(0));
				await coordinator.revokeMachine(machineId);
			},
		],
		[
			"timeout",
			idle,
			({ machineId, sessions }) =>
				coordinator.heartbeatMachine(machineId, {
					connectionId: sessions.second,
					register: true,
					programs: readyReport(),
					runs: [],
				}),
		],
		[
			"timeout",
			{ ...idle, connected: "none", seen: -60 },
			() => coordinator.reconcileOnce(),
		],
		["timeout", idle, () => gateway.pass(60)],
	];
	const outcomes = [];
	for (const [, scene, fail] of ways) {
		const staged = await gateway.stage(scene);
		const { machineId, sessions } = staged;
		for (let index = 0; index < 3; index += 1) {
			await queueRun(machineId, { isDelivered: false });
		}
		await coordinator.pullMachineJobs(machineId, machineName, {
			connectionId: sessions.first,
			freeSlots: 3,
			waitMs: 0,
		});
		await fail(staged);
		await gateway.quiet();
		const events = await store.eventsAfter(deliveryId, 0);
		const cards = events.flatMap((event) =>
			event.kind === "recovery.failed" && event.machineId === machineId
				? [`${event.cause}: ${event.runIds.length}`]
				: [],
		);
		outcomes.push(cards);
	}
	assert.deepEqual(
		outcomes,
		ways.map(([cause]) => [`${cause}: 3`]),
	);
});
