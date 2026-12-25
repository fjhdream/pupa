import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
	MachineToken,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import {
	eventually,
	finishedRuns,
	outcomeOf,
	queuedRunIds,
	quietLog,
	readEvents,
	say,
	tempDir,
} from "../server/testing.ts";
import { setUp, unusedPort, waitUntil } from "./machine-test-helpers.ts";
import { runMachine } from "./run-machine.ts";

const idleExitMs = 300;

async function settledWithin(running: Promise<void>, ms: number, what: string) {
	const late = sleep(ms).then(() => {
		throw new Error(`timed out waiting until ${what}`);
	});
	await Promise.race([running, late]);
}

function watch(running: Promise<void>) {
	const state = { exited: false };
	running.then(
		() => {
			state.exited = true;
		},
		() => {},
	);
	return state;
}

async function wakeForMention(
	t: Parameters<typeof setUp>[0],
	refuse: (request: Request) => Response | undefined = () => undefined,
) {
	let pulls = 0;
	const setup = await setUp(
		t,
		(request) => {
			if (new URL(request.url).pathname === machinePaths.pull) pulls += 1;
			return refuse(request);
		},
		{ disconnectGraceMs: 30_000 },
	);
	const first = setup.connect(createScriptedRunner());
	await setup.online(true);
	await setup.machineAgent();
	await first.stop();
	await say(setup.ana.client, setup.delivery.id, "@claude 醒来");
	async function twoMorePulls() {
		const seen = pulls;
		await waitUntil(() => pulls >= seen + 2, "two more pulls", 20_000);
	}
	return { ...setup, twoMorePulls };
}

test("a program with an idle limit stays while its run is going and exits after it", async (t) => {
	const { ana, delivery, connect, twoMorePulls } = await wakeForMention(t);
	let started = false;
	const gate = Promise.withResolvers<void>();
	const { running } = connect(
		async ({ signal }) => {
			started = true;
			await Promise.race([
				gate.promise,
				new Promise((_resolve, reject) =>
					signal.addEventListener("abort", () => reject(signal.reason)),
				),
			]);
			return { reply: "醒了，做完了。" };
		},
		{ idleExitMs },
	);
	const program = watch(running);

	await eventually(async () => started, "the woken program started the run");
	await sleep(idleExitMs * 2);
	await twoMorePulls();
	assert.equal(program.exited, false);

	gate.resolve();
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));
	assert.equal(outcomeOf(events, queuedRunIds(events)[0])?.kind, "succeeded");
	await settledWithin(running, 10_000, "the idle program exits");
});

test("a program that is to stop when idle stays online until then and finishes its run", async (t) => {
	const { ana, delivery, connect, twoMorePulls } = await wakeForMention(t);
	const gate = Promise.withResolvers<void>();
	const stopWhenIdle = new AbortController();
	let started = false;
	const { running } = connect(
		async () => {
			started = true;
			await gate.promise;
			return { reply: "做完了。" };
		},
		{ stopWhenIdle: stopWhenIdle.signal },
	);
	const program = watch(running);
	await eventually(async () => started, "the program started the run");
	stopWhenIdle.abort();
	await twoMorePulls();
	assert.equal(program.exited, false);

	gate.resolve();
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));
	assert.equal(outcomeOf(events, queuedRunIds(events)[0])?.kind, "succeeded");
	await settledWithin(running, 10_000, "the idle program stops");
});

test("a program with an idle limit stays until the server has taken its result", async (t) => {
	let holdResults = true;
	let refusedResults = 0;
	const { ana, delivery, connect, twoMorePulls } = await wakeForMention(
		t,
		(request) => {
			if (!holdResults || !new URL(request.url).pathname.endsWith("/result")) {
				return undefined;
			}
			refusedResults += 1;
			return new Response(null, { status: 503 });
		},
	);
	const { running } = connect(
		createScriptedRunner({ reply: "结果稍后送到。" }),
		{ idleExitMs },
	);
	const program = watch(running);

	await eventually(
		async () => refusedResults > 0,
		"the program tried to send its result",
	);
	await sleep(idleExitMs * 2);
	await twoMorePulls();
	assert.equal(program.exited, false);

	holdResults = false;
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));
	assert.equal(outcomeOf(events, queuedRunIds(events)[0])?.kind, "succeeded");
	await settledWithin(running, 10_000, "the idle program exits");
});

test("a program with an idle limit exits when the server stays unreachable", async (t) => {
	const port = await unusedPort();
	const stopping = new AbortController();
	t.after(() => stopping.abort());
	const running = runMachine({
		serverUrl: `http://127.0.0.1:${port}`,
		token: MachineToken.parse(`pmt_${"a".repeat(43)}`),
		workspacesRoot: tempDir(),
		runners: { "claude-code": createScriptedRunner() },
		log: quietLog,
		signal: stopping.signal,
		retryDelaysMs: [5, 5],
		probe: async () => readyReport(),
		idleExitMs,
		childrenDir: tempDir(),
	});

	await settledWithin(running, 10_000, "the unreachable program exits");
});
