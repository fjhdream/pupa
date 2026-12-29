import assert from "node:assert/strict";
import { test } from "node:test";
import { machinePaths } from "../../packages/contract/src/machine-api.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import { paths } from "../../packages/contract/src/web-api.ts";
import { createLogger } from "../runtime/log.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import {
	eventually,
	finishedRuns,
	outcomeOf,
	queuedRunIds,
	readEvents,
	say,
	startedRuns,
} from "../server/testing.ts";
import {
	readHeartbeat,
	setUp,
	waitingRunner,
	waitUntil,
} from "./machine-test-helpers.ts";

test("a machine that disconnects during a run fails the run", async (t) => {
	const { ana, delivery, connect, online, machineAgent } = await setUp(
		t,
		undefined,
		{ disconnectGraceMs: 200 },
	);
	const waiting = waitingRunner();
	const { stop } = connect(waiting.runner);
	await online(true);
	await machineAgent();
	await say(ana.client, delivery.id, "@claude take your time");
	await readEvents(ana.client, delivery.id, (events) =>
		events.some((event) => event.kind === "run.progress"),
	);

	await stop();
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

	await waiting.sawAbort;
	assert.deepEqual(outcomeOf(events, queuedRunIds(events)[0]), {
		kind: "failed",
		failure: { reason: "machine-disconnected", machineName: "Ana's laptop" },
	});
	assert.equal(
		events.filter((event) => event.kind === "run.finished").length,
		1,
	);
	await online(false);
});

test("while the socket is down the machine retries every second", async (t) => {
	const lines: string[] = [];
	let started = false;
	let jobs = 0;
	const { ana, delivery, connect, online, machineAgent, dropConnections } =
		await setUp(
			t,
			async (request) => {
				if ((await readHeartbeat(request))?.register !== true) {
					return undefined;
				}
				jobs += 1;
				return jobs === 1 ? undefined : new Response(null, { status: 503 });
			},
			{ disconnectGraceMs: 30_000 },
		);
	connect(
		async (request) => {
			started = true;
			await new Promise((resolve) => {
				request.signal.addEventListener("abort", () => resolve(undefined), {
					once: true,
				});
			});
			return { reply: "停了" };
		},
		{
			graceMs: 5_000,
			log: createLogger((line) => lines.push(line)),
		},
	);
	await online(true);
	await machineAgent();
	await say(ana.client, delivery.id, "@claude 等");
	await eventually(async () => started, "the child started");
	dropConnections();
	await eventually(
		async () =>
			lines.filter((line) => line.includes("machine.reconnecting")).length >= 3,
		"the machine retried",
	);
	const waits = lines
		.filter((line) => line.includes("machine.reconnecting"))
		.map((line) => /"inMs":(\d+)/.exec(line)?.[1]);
	assert.deepEqual(waits.slice(0, 3), ["1000", "1000", "1000"]);
});

test("the local grace stops a child the server did not claim back", async (t) => {
	let aborted = false;
	const lines: string[] = [];
	const { ana, delivery, connect, online, machineAgent, dropConnections } =
		await setUp(t, undefined, { disconnectGraceMs: 30_000 });
	let started = false;
	connect(
		async (request) => {
			started = true;
			request.signal.addEventListener("abort", () => {
				aborted = true;
			});
			await new Promise((resolve) => {
				request.signal.addEventListener("abort", () => resolve(undefined), {
					once: true,
				});
			});
			return { reply: "不该写完" };
		},
		{ graceMs: 400, log: createLogger((line) => lines.push(line)) },
	);
	await online(true);
	await machineAgent();
	await say(ana.client, delivery.id, "@claude 宽限");
	await eventually(async () => started, "the child started");
	dropConnections();
	await eventually(
		async () => lines.some((line) => line.includes("machine.grace_elapsed")),
		"the grace timer dropped the connection",
	);
	await eventually(async () => aborted, "the local grace stopped the child");
});

test("a claim leaves out a child that was aborted and has not exited", async (t) => {
	const exit = Promise.withResolvers<void>();
	let claimed: string[] | undefined;
	let started = false;
	let aborted = false;
	const { ana, delivery, connect, online, machineAgent, dropConnections } =
		await setUp(
			t,
			async (request) => {
				const hb = await readHeartbeat(request);
				if (aborted && hb?.register) {
					claimed ??= hb.runs?.map((run) => run.runId) ?? [];
				}
				return undefined;
			},
			{ disconnectGraceMs: 30_000 },
		);
	connect(
		async (request) => {
			started = true;
			request.signal.addEventListener("abort", () => {
				aborted = true;
			});
			await exit.promise;
			return { reply: "不该写完" };
		},
		{ graceMs: 400 },
	);
	try {
		await online(true);
		await machineAgent();
		const reading = readEvents(ana.client, delivery.id, startedRuns(1));
		await say(ana.client, delivery.id, "@claude 中止");
		await eventually(() => started, "the child started");
		const runId = queuedRunIds(await reading)[0];
		assert.ok(runId);
		dropConnections();
		await eventually(() => aborted, "the grace aborted the child");
		await eventually(
			() => claimed !== undefined,
			"the machine registered again",
		);
		assert.equal(claimed?.includes(runId), false);
		await online(true);
	} finally {
		exit.resolve();
	}
});

test("a result delivered during a drop does not kill the next job", {
	timeout: 20_000,
}, async (t) => {
	let streams = 0;
	let release = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let calls = 0;
	let secondStarted = false;
	let secondAborted = false;
	const { ana, delivery, connect, online, machineAgent, dropConnections } =
		await setUp(
			t,
			async (request) => {
				if ((await readHeartbeat(request))?.register === true) {
					streams += 1;
				}
				return undefined;
			},
			{ disconnectGraceMs: 30_000 },
		);
	connect(
		async (request) => {
			calls += 1;
			if (calls === 1) {
				await gate;
				return { reply: "第一份" };
			}
			secondStarted = true;
			request.signal.addEventListener("abort", () => {
				secondAborted = true;
			});
			await new Promise((resolve) => {
				request.signal.addEventListener("abort", () => resolve(undefined), {
					once: true,
				});
			});
			return { reply: "不该停" };
		},
		{ graceMs: 2_500 },
	);
	await online(true);
	await machineAgent();
	await say(ana.client, delivery.id, "@claude 第一");
	await eventually(async () => calls === 1, "the first child started");
	dropConnections();
	release();
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));
	assert.equal(outcomeOf(events, queuedRunIds(events)[0])?.kind, "succeeded");
	await online(true);
	await say(ana.client, delivery.id, "@claude 第二");
	await eventually(async () => secondStarted, "the next child started");
	const open = streams;
	await new Promise((resolve) => setTimeout(resolve, 2_000));
	assert.equal(secondAborted, false);
	assert.equal(streams, open);
});

test("a drop with no job, and a second outage, both reconnect every second", {
	timeout: 20_000,
}, async (t) => {
	const lines: string[] = [];
	let opened = 0;
	let block = false;
	const { connect, online, dropConnections } = await setUp(
		t,
		async (request) => {
			if ((await readHeartbeat(request))?.register !== true) {
				return undefined;
			}
			opened += 1;
			if (opened === 1 || !block) return undefined;
			return new Response(null, { status: 503 });
		},
		{ disconnectGraceMs: 30_000 },
	);
	connect(createScriptedRunner(), {
		graceMs: 1_500,
		log: createLogger((line) => lines.push(line)),
	});
	await online(true);
	block = true;
	dropConnections();
	const waits = () =>
		lines
			.filter((line) => line.includes("machine.reconnecting"))
			.map((line) => /"inMs":(\d+)/.exec(line)?.[1]);
	await eventually(
		async () => waits().includes("1000") && waits().includes("2000"),
		"the first outage waits one second, then backs off",
	);
	block = false;
	await online(true);
	const logged = lines.length;
	block = true;
	dropConnections();
	await eventually(async () => {
		const again = lines
			.slice(logged)
			.filter((line) => line.includes("machine.reconnecting"))
			.map((line) => /"inMs":(\d+)/.exec(line)?.[1]);
		return again[0] === "1000" && again[1] === "1000";
	}, "the next outage waits one second again");
});

test("revoking the machine while it is disconnected stops the child", async (t) => {
	let started = false;
	let aborted = false;
	const {
		ana,
		delivery,
		connect,
		online,
		machineAgent,
		dropConnections,
		machine,
	} = await setUp(t, undefined, { disconnectGraceMs: 30_000 });
	const running = connect(async (request) => {
		started = true;
		request.signal.addEventListener("abort", () => {
			aborted = true;
		});
		await new Promise((resolve) => {
			request.signal.addEventListener("abort", () => resolve(undefined), {
				once: true,
			});
		});
		return { reply: "不该写完" };
	});
	void running.running.catch(() => {});
	await online(true);
	await machineAgent();
	await say(ana.client, delivery.id, "@claude 撤销");
	await eventually(async () => started, "the child started");
	dropConnections();
	const revoked = await ana.client.delete(paths.machine(machine.id));
	assert.equal(revoked.status, 204);
	await eventually(async () => aborted, "the child stopped after revocation");
});

test("cancelling a run while the socket is down stops the child on the next claim", async (t) => {
	let started = false;
	let aborted = false;
	const { ana, delivery, connect, online, machineAgent, dropConnections } =
		await setUp(t, undefined, { disconnectGraceMs: 30_000 });
	connect(async (request) => {
		started = true;
		request.signal.addEventListener("abort", () => {
			aborted = true;
		});
		await new Promise((resolve) => {
			request.signal.addEventListener("abort", () => resolve(undefined), {
				once: true,
			});
		});
		return { reply: "不该写完" };
	});
	await online(true);
	await machineAgent();
	const reading = readEvents(ana.client, delivery.id, startedRuns(1));
	await say(ana.client, delivery.id, "@claude 取消");
	await eventually(async () => started, "the child started");
	const events = await reading;
	const runId = queuedRunIds(events)[0];
	assert.ok(runId);
	dropConnections();
	const cancelled = await ana.client.post(paths.cancelRun(delivery.id, runId));
	assert.equal(cancelled.status, 202);
	await eventually(async () => aborted, "the child stopped after cancel");
});

test("a server that takes the machine but fails every pull is tried less and less often", {
	timeout: 20_000,
}, async (t) => {
	const lines: string[] = [];
	const { connect } = await setUp(t, (request) =>
		new URL(request.url).pathname === machinePaths.pull
			? new Response(null, { status: 500 })
			: undefined,
	);
	let checks = 0;
	connect(createScriptedRunner(), {
		log: createLogger((line) => lines.push(line)),
		probe: async () => {
			checks += 1;
			return readyReport();
		},
	});
	function waits() {
		return lines
			.filter((line) => line.includes("machine.reconnecting"))
			.map((line) => /"inMs":(\d+)/.exec(line)?.[1]);
	}
	await waitUntil(() => waits().length >= 3, "three reconnects", 15_000);

	assert.deepEqual(waits().slice(0, 3), ["1000", "2000", "4000"]);
	assert.ok(checks <= 3, `the programs were checked ${checks} times`);
});

test("a heartbeat that loses its connection is sent again and leaves the pull alone", {
	timeout: 20_000,
}, async (t) => {
	const pullOpen = Promise.withResolvers<void>();
	const firstPull = Promise.withResolvers<string>();
	const lines: string[] = [];
	let lost = 0;
	const { connect, online } = await setUp(t, async (request, _app, env) => {
		if (new URL(request.url).pathname === machinePaths.pull) {
			const { outgoing } = env;
			outgoing.once("close", () =>
				firstPull.resolve(outgoing.writableFinished ? "answered" : "broken"),
			);
			pullOpen.resolve();
			return undefined;
		}
		if ((await readHeartbeat(request))?.register !== false || lost > 0) {
			return undefined;
		}
		lost += 1;
		env.incoming.socket?.destroy();
		return new Response(null, { status: 503 });
	});
	connect(createScriptedRunner(), {
		log: createLogger((line) => lines.push(line)),
		probe: async () => {
			await pullOpen.promise;
			return readyReport();
		},
	});
	await online(true);

	assert.equal(lost, 1);
	assert.equal(await firstPull.promise, "answered");
	assert.deepEqual(
		lines.filter((line) => line.includes("machine.disconnected")),
		[],
	);
});
