import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "../../../../packages/contract/src/ids.ts";
import { version } from "../../../../packages/contract/src/version.ts";
import {
	checkRows,
	createLegacyStreamSpy,
	interrupted,
	openGateway,
	pullContract,
	running,
	type Scene,
	type Staged,
	streamContract,
} from "../../gateway-testing.ts";
import { at } from "../../run-queue-testing.ts";

interface Sender {
	epoch?: number;
	contract?: string;
}

const current: Sender = { epoch: 1, contract: pullContract };
const oldProgram: Sender = { contract: streamContract };
const waiting: Partial<Scene> = { status: "waiting", lease: null, grace: 5 };

const taken: Array<[Sender, Array<Partial<Scene>>]> = [
	[
		current,
		[
			{},
			waiting,
			{ status: "settling" },
			{ connected: "none" },
			// Nobody else was sent the run, so the replaced session still counts.
			{ connected: "second" },
			{ contract: streamContract },
		],
	],
	// This database never handed out the lease that the machine names.
	[{ ...current, epoch: 3 }, [{ ...waiting, epoch: 0 }]],
	[{}, [{}]],
	[
		oldProgram,
		[
			{},
			{ connected: "none" },
			// The new session has not said yet which runs it still has.
			{ connected: "second", reported: false },
		],
	],
];
const refused: Array<[Sender, Array<Partial<Scene>>]> = [
	[
		current,
		[{ status: "finished" }, { ...waiting, rerun: true }, { host: "server" }],
	],
	[{ ...current, epoch: 2 }, [{}, waiting]],
	[{ contract: pullContract }, [{}]],
	// The first version that pulls, and so has to name the lease.
	[{ contract: "1.10.0" }, [{}]],
	[oldProgram, [{ connected: "second" }, { connected: "revoked" }]],
];

test("a machine's result ends the run it was sent, and no other", async (t) => {
	const gateway = await openGateway(t);

	function reply({ epoch, contract }: Sender) {
		return ({ machineId, runId }: Staged) =>
			gateway.coordinator.finishMachineRun(
				machineId,
				runId,
				{ kind: "replied", reply: `Reply of ${runId}`, epoch },
				contract === undefined ? undefined : version(contract),
			);
	}

	for (const [sender, scenes] of taken) {
		await checkRows(
			gateway,
			running,
			scenes.map((scene) => [
				scene,
				{
					answer: true,
					run: {
						status: "finished",
						...(scene.lease === null ? {} : { leaseExpiresAt: null }),
					},
					story: ["succeeded"],
				},
			]),
			reply(sender),
		);
	}
	for (const [sender, scenes] of refused) {
		await checkRows(
			gateway,
			running,
			scenes.map((scene) => [scene, { answer: false }]),
			reply(sender),
		);
	}
	const cancelled = {
		answer: false,
		run: { status: "finished", leaseExpiresAt: null },
		story: ["cancelled"],
	};
	await checkRows(
		gateway,
		running,
		[[{ cancelled: true }, cancelled]],
		reply(current),
	);
	await checkRows(
		gateway,
		running,
		[[{}, { ...cancelled, run: { ...cancelled.run, cancelRequested: true } }]],
		(staged) =>
			interrupted(
				"in the room",
				() => gateway.store.requestDurableRunCancel(staged.runId, at(0)),
				() => reply(current)(staged),
			),
	);

	const [mine, theirs] = [
		await gateway.stage(running),
		await gateway.stage(running),
	];
	for (const runId of [theirs.runId, newId.run()]) {
		assert.equal(await reply(current)({ ...mine, runId }), false);
	}
	assert.deepEqual(await theirs.changes(), { run: {}, story: [] });

	const failure = { reason: "agent" as const, detail: "It crashed." };
	assert.equal(
		await gateway.coordinator.finishMachineRun(mine.machineId, mine.runId, {
			kind: "failed",
			failure,
			epoch: 1,
		}),
		true,
	);
	assert.deepEqual((await mine.changes()).story, ["failed: agent"]);
	assert.equal(await reply(current)(theirs), true);
	const events = await gateway.store.eventsAfter(gateway.deliveryId, 0);
	assert.ok(
		events.some(
			(event) =>
				event.kind === "message.posted" &&
				event.message.body === `Reply of ${theirs.runId}`,
		),
	);
});

test("a machine's steps reach the room and renew the lease it holds", async (t) => {
	const gateway = await openGateway(t);

	function step({ epoch, contract }: Sender) {
		return ({ machineId, runId }: Staged) =>
			gateway.coordinator.recordMachineSteps(
				machineId,
				runId,
				{ batch: 0, steps: [{ kind: "note", text: "Reading" }], epoch },
				contract === undefined ? undefined : version(contract),
			);
	}

	for (const [sender, scenes] of taken) {
		await checkRows(
			gateway,
			running,
			scenes.map((scene) => [
				scene,
				{
					answer: true,
					run: {
						stepCount: 1,
						nextBatch: 1,
						...(scene.status === undefined && {
							leaseExpiresAt: scene.contract === streamContract ? 75 : 4.5,
						}),
					},
					story: ["step: note"],
				},
			]),
			step(sender),
		);
	}
	for (const [sender, scenes] of refused) {
		await checkRows(
			gateway,
			running,
			scenes.map((scene) => [scene, { answer: false }]),
			step(sender),
		);
	}
	await checkRows(
		gateway,
		running,
		[[{ cancelled: true }, { answer: false }]],
		step(current),
	);
	await checkRows(
		gateway,
		running,
		[[{}, { answer: false, run: { cancelRequested: true } }]],
		(staged) =>
			interrupted(
				"in the room",
				() => gateway.store.requestDurableRunCancel(staged.runId, at(0)),
				() => step(current)(staged),
			),
	);
	const [mine, theirs] = [
		await gateway.stage(running),
		await gateway.stage(running),
	];
	for (const runId of [theirs.runId, newId.run()]) {
		assert.equal(await step(current)({ ...mine, runId }), false);
	}
	assert.deepEqual(await theirs.changes(), { run: {}, story: [] });
});

test("a room shows each step once, and says when a run took too many", async (t) => {
	const { stage, coordinator, rooms, deliveryId } = await openGateway(t);
	const most = 2_000;
	for (const [sizes, shown] of [
		[
			[most - 1, 3, 5],
			[most - 1, most + 1, most + 1],
		],
		[
			[most, 1, 1],
			[most, most + 1, most + 1],
		],
		[[most + 1], [most + 1]],
	] as const) {
		const { machineId, runId } = await stage(running);
		async function send(batch: number, size: number) {
			const accepted = await coordinator.recordMachineSteps(machineId, runId, {
				batch,
				steps: Array.from({ length: size }, () => ({
					kind: "note",
					text: "Reading",
				})),
				epoch: 1,
			});
			assert.equal(accepted, true);
			const run = await rooms.withRoom(deliveryId, async (room) =>
				room.state().runs.get(runId),
			);
			return run?.steps ?? [];
		}
		for (const [batch, size] of sizes.entries()) {
			const steps = await send(batch, size);
			assert.equal(steps.length, shown[batch]);
			const last = steps.at(-1);
			assert.ok(last?.kind === "note");
			const isCut = steps.length > most;
			assert.equal(last.text !== "Reading", isCut);
			assert.equal(last.text.includes(String(most)), isCut);
			// The machine did not hear that it arrived.
			assert.equal((await send(batch, size)).length, steps.length);
		}
	}
});

test("a machine is online while its session is fresh, and can be mentioned within its grace", async (t) => {
	const { coordinator, store, stage, startPull } = await openGateway(t);
	const queued: Scene = {
		...running,
		status: "finished",
		started: false,
		dispatched: false,
	};
	const online = {
		online: true,
		mentionable: false,
		admission: "ready",
		program: "ready",
	};
	const gone = {
		online: false,
		mentionable: false,
		admission: "offline",
		program: "offline",
	};
	const away = { ...gone, mentionable: true, admission: "may return" };
	const stream = { contract: streamContract };

	async function look({ machineId }: Pick<Staged, "machineId">) {
		const admission = await coordinator.machineAdmission(
			machineId,
			"Box",
			"claude-code",
		);
		const contract = await coordinator.machineContract(machineId);
		const machine = await store.machineState(machineId);
		const view = machine && coordinator.machineView(machine);
		return {
			online: await coordinator.isMachineOnline(machineId),
			mentionable: await coordinator.isMachineMentionable(machineId),
			admission:
				admission.kind === "offline" && admission.mentionable
					? "may return"
					: admission.kind,
			program: view?.programs["claude-code"].state,
			contract: contract && `${contract.major}.${contract.minor}`,
		};
	}
	const contract = pullContract.split(".").slice(0, 2).join(".");
	const none = { contract: undefined };
	await checkRows<Record<string, unknown>>(
		{ stage },
		queued,
		[
			[{ seen: -4.4 }, { answer: { ...online, contract } }],
			[{ seen: -4.5 }, { answer: { ...away, ...none } }],
			[{ seen: -9.9 }, { answer: { ...away, ...none } }],
			[{ seen: -10 }, { answer: { ...gone, ...none } }],
			[
				{ reported: false },
				{
					answer: {
						...online,
						admission: "checking",
						program: "checking",
						contract,
					},
				},
			],
			[{ ...stream, seen: -74 }, { answer: { ...online, contract: "1.9" } }],
			[{ ...stream, seen: -75 }, { answer: { ...gone, ...none } }],
			[{ connected: "none" }, { answer: { ...away, ...none } }],
			[{ connected: "none", seen: -10 }, { answer: { ...gone, ...none } }],
			[
				{ connected: "none", seen: -10, machineGrace: 1 },
				{ answer: { ...away, ...none } },
			],
			[
				{ connected: "none", seen: -10, machineGrace: 0 },
				{ answer: { ...gone, ...none } },
			],
			[
				{ connected: "revoked" },
				{
					answer: {
						...gone,
						admission: "revoked",
						program: undefined,
						...none,
					},
				},
			],
		],
		look,
	);

	// A pull or a stream that is still open proves the machine is there.
	const { machineId, sessions } = await stage(queued);
	const hangUp = new AbortController();
	const pull = startPull(machineId, sessions.first, hangUp.signal);
	await pull.waits;
	await store.touchMachine(machineId, at(-20));
	assert.equal((await look({ machineId })).online, true);
	hangUp.abort();
	await pull.answer;
	assert.deepEqual(await look({ machineId }), { ...away, ...none });

	const close = await coordinator.connectLegacyStream(
		machineId,
		"Box",
		sessions.second,
		createLegacyStreamSpy().connection,
		version(pullContract),
	);
	await store.touchMachine(machineId, at(-20));
	assert.equal((await look({ machineId })).online, true);
	await close();
	assert.equal((await look({ machineId })).online, false);
});
