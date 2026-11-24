import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createLogger } from "../server/log.ts";
import { RunnerFailedError } from "../server/runner-failure.ts";
import { createScriptedRunner } from "../server/runners/scripted.ts";
import type { AgentRunner, RunRequest } from "../server/runs.ts";
import {
	addAgent,
	type Client,
	clientFor,
	createDelivery,
	createMachine,
	expectError,
	finishedRuns,
	inviteToJoin,
	json,
	listen,
	outcomeOf,
	password,
	queuedRunIds,
	quietLog,
	readEvents,
	say,
	sessionCookieOf,
	setUpAdmin,
	startPupa,
	tempDir,
} from "../server/testing.ts";
import { MachineList, MachineToken, paths } from "../shared/api.ts";
import type { RunStep } from "../shared/events.ts";
import { newId } from "../shared/ids.ts";
import {
	MachineReplacedError,
	MachineTokenRejectedError,
	runMachine,
} from "./run-machine.ts";

const refuseOnServer: AgentRunner = async () => {
	throw new Error("This agent must not run on the server.");
};

const eventually = async (check: () => Promise<boolean>, what: string) => {
	const deadline = Date.now() + 5000;
	while (!(await check())) {
		assert.ok(Date.now() < deadline, `timed out waiting until ${what}`);
		await sleep(10);
	}
};

const machinesOf = async (client: Client) =>
	MachineList.parse(await json(await client.get(paths.machines))).machines;

const setUp = async (
	t: { after(fn: () => Promise<void>): void },
	intercept?: (request: Request) => Response | undefined,
) => {
	const pupa = startPupa({ runner: refuseOnServer });
	const server = await listen(pupa.app, intercept);
	const stops: Array<() => Promise<void>> = [];
	t.after(async () => {
		for (const stop of stops) await stop();
		server.close();
		await pupa.close();
	});
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const created = await createMachine(ana.client, "Ana's laptop");
	const workspaceDir = tempDir();
	const connect = (
		runner: AgentRunner,
		token: MachineToken = created.token,
	) => {
		const stopping = new AbortController();
		const running = runMachine({
			serverUrl: server.url,
			token,
			workspaceDir,
			runners: { "claude-code": runner },
			log: quietLog,
			signal: stopping.signal,
			retryDelaysMs: [5, 5],
		});
		const stop = async () => {
			stopping.abort();
			await running.catch(() => {});
		};
		stops.push(stop);
		return { running, stop };
	};
	const online = (expected: boolean) =>
		eventually(
			async () =>
				(await machinesOf(ana.client)).some(
					(machine) =>
						machine.id === created.machine.id && machine.online === expected,
				),
			`the machine is ${expected ? "online" : "offline"}`,
		);
	const machineAgent = () =>
		addAgent(ana.client, delivery.id, "claude", {
			kind: "machine",
			machineId: created.machine.id,
			acceptsRoomCommands: true,
		});
	return {
		pupa,
		ana,
		delivery,
		machine: created.machine,
		token: created.token,
		workspaceDir,
		connect,
		online,
		machineAgent,
	};
};

test("a member creates, lists, and revokes their own machines", async (t) => {
	const { pupa, ana, delivery, machine, token, connect, online } =
		await setUp(t);
	const bo = await inviteToJoin(pupa.app, ana.client, delivery.id, {
		email: "bo@example.com",
		displayName: "Bo",
	});

	assert.match(token, /^pmt_/);
	assert.equal(machine.online, false);
	assert.deepEqual(await machinesOf(ana.client), [machine]);
	assert.deepEqual(await machinesOf(bo.client), []);

	const { running } = connect(createScriptedRunner());
	await online(true);

	await expectError(
		await bo.client.delete(paths.machine(machine.id)),
		404,
		"not_found",
	);
	await expectError(
		await ana.client.delete(paths.machine(newId.machine())),
		404,
		"not_found",
	);
	assert.equal(
		(await ana.client.delete(paths.machine(machine.id))).status,
		204,
	);
	assert.deepEqual(await machinesOf(ana.client), []);
	await assert.rejects(running, MachineTokenRejectedError);
	await expectError(
		await ana.client.delete(paths.machine(machine.id)),
		404,
		"not_found",
	);
});

test("a mention of a machine agent runs on the machine and posts its reply", async (t) => {
	const {
		ana,
		delivery,
		machine,
		workspaceDir,
		connect,
		online,
		machineAgent,
	} = await setUp(t);
	const steps: RunStep[] = [
		{ kind: "note", text: "Looking at the machine's files." },
		{ kind: "tool", callId: "m-1", tool: "Bash", summary: "ls" },
		{ kind: "tool-result", callId: "m-1", ok: true },
		{ kind: "note", text: "Nothing to change." },
	];
	const scripted = createScriptedRunner({
		steps,
		reply: "Done on the laptop.",
	});
	const requests: RunRequest[] = [];
	connect((request, emit) => {
		requests.push(request);
		return scripted(request, emit);
	});
	await online(true);
	const agentId = await machineAgent();

	await say(ana.client, delivery.id, "@claude check the laptop");
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

	const joined = events.find(
		(event) => event.kind === "member.joined" && event.member.id === agentId,
	);
	assert.ok(joined?.kind === "member.joined" && joined.member.kind === "agent");
	assert.deepEqual(joined.member.agent.host, {
		kind: "machine",
		machineId: machine.id,
		machineName: "Ana's laptop",
	});
	const [runId] = queuedRunIds(events);
	assert.deepEqual(
		events.flatMap((event) =>
			event.kind === "run.progress" ? [event.step] : [],
		),
		steps,
	);
	const outcome = outcomeOf(events, runId);
	assert.ok(outcome?.kind === "succeeded");
	const reply = events.find(
		(event) =>
			event.kind === "message.posted" &&
			event.message.id === outcome.replyMessageId,
	);
	assert.ok(reply?.kind === "message.posted");
	assert.deepEqual(
		{ author: reply.message.authorId, body: reply.message.body },
		{ author: agentId, body: "Done on the laptop." },
	);
	assert.equal(requests.length, 1);
	assert.equal(requests[0]?.workspaceDir, workspaceDir);
	assert.equal(requests[0]?.model, "claude-haiku-5-5");
	assert.ok(
		requests[0]?.prompt.endsWith(
			"Request to act on:\n@ana-lima: @claude check the laptop",
		),
	);
});

test("a machine agent whose machine is not connected fails with the machine's name", async (t) => {
	const { ana, delivery, machineAgent } = await setUp(t);
	await machineAgent();

	await say(ana.client, delivery.id, "@claude anyone there?");
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

	assert.deepEqual(outcomeOf(events, queuedRunIds(events)[0]), {
		kind: "failed",
		failure: { reason: "machine-offline", machineName: "Ana's laptop" },
	});
});

test("an agent that fails on the machine reports what it said", async (t) => {
	const { ana, delivery, connect, online, machineAgent } = await setUp(t);
	connect(async () => {
		throw new Error("The laptop's disk is full.");
	});
	await online(true);
	await machineAgent();

	await say(ana.client, delivery.id, "@claude build it");
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

	assert.deepEqual(outcomeOf(events, queuedRunIds(events)[0]), {
		kind: "failed",
		failure: { reason: "agent", detail: "The laptop's disk is full." },
	});
});

const waitingRunner = () => {
	let aborted = () => {};
	const sawAbort = new Promise<void>((resolve) => {
		aborted = resolve;
	});
	const runner: AgentRunner = ({ signal }, emit) =>
		new Promise((_resolve, reject) => {
			emit({ kind: "note", text: "Working on the machine." });
			signal.addEventListener(
				"abort",
				() => {
					aborted();
					reject(signal.reason);
				},
				{ once: true },
			);
		});
	return { runner, sawAbort };
};

test("a machine that disconnects during a run fails the run", async (t) => {
	const { ana, delivery, connect, online, machineAgent } = await setUp(t);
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

test("a cancel reaches the agent on the machine", async (t) => {
	const { ana, delivery, connect, online, machineAgent } = await setUp(t);
	const waiting = waitingRunner();
	connect(waiting.runner);
	await online(true);
	await machineAgent();
	await say(ana.client, delivery.id, "@claude start something long");
	const working = await readEvents(ana.client, delivery.id, (events) =>
		events.some((event) => event.kind === "run.progress"),
	);
	const [runId] = queuedRunIds(working);
	assert.ok(runId);

	const response = await ana.client.post(paths.cancelRun(delivery.id, runId));

	assert.equal(response.status, 202);
	await waiting.sawAbort;
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));
	assert.deepEqual(outcomeOf(events, runId), { kind: "cancelled" });
	await online(true);
});

test("placing an agent on a machine must say the machine takes the room's commands", async (t) => {
	const { ana, delivery, machine } = await setUp(t);

	await expectError(
		await ana.client.post(paths.agents(delivery.id), {
			handle: "laptop",
			displayName: "Laptop",
			model: "claude-haiku-5-5",
			host: { kind: "machine", machineId: machine.id },
		}),
		400,
		"invalid_request",
	);
});

test("a second program with the same token replaces the first, which stops", async (t) => {
	const { ana, delivery, connect, online, machineAgent } = await setUp(t);
	const first = connect(
		createScriptedRunner({ reply: "From the first program." }),
	);
	await online(true);

	connect(createScriptedRunner({ reply: "From the second program." }));

	await assert.rejects(first.running, MachineReplacedError);
	await online(true);
	await machineAgent();
	await say(ana.client, delivery.id, "@claude who is there?");
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));
	const replies = events.flatMap((event) =>
		event.kind === "message.posted" ? [event.message.body] : [],
	);
	assert.ok(replies.includes("From the second program."));
});

const failing = (path: RegExp, times: number) => {
	const failed = new Map<string, number>();
	return {
		failed,
		intercept: (request: Request) => {
			const { pathname } = new URL(request.url);
			if (request.method !== "POST" || !path.test(pathname)) return undefined;
			const count = failed.get(pathname) ?? 0;
			if (count >= times) return undefined;
			failed.set(pathname, count + 1);
			return new Response(null, { status: 503 });
		},
	};
};

test("a machine retries a step or result post that fails", async (t) => {
	const flaky = failing(/^\/api\/machine\/jobs\/[^/]+\/(steps|result)$/, 2);
	const { ana, delivery, connect, online, machineAgent } = await setUp(
		t,
		flaky.intercept,
	);
	const steps: RunStep[] = [{ kind: "note", text: "Through a flaky link." }];
	connect(createScriptedRunner({ steps, reply: "Delivered anyway." }));
	await online(true);
	await machineAgent();

	await say(ana.client, delivery.id, "@claude try");
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

	assert.deepEqual([...flaky.failed.values()], [2, 2]);
	assert.deepEqual(
		events.flatMap((event) =>
			event.kind === "run.progress" ? [event.step] : [],
		),
		steps,
	);
	assert.equal(outcomeOf(events, queuedRunIds(events)[0])?.kind, "succeeded");
});

test("a machine that cannot deliver a result reconnects, so the run fails instead of hanging", async (t) => {
	const broken = failing(/\/result$/, Number.POSITIVE_INFINITY);
	const { ana, delivery, connect, online, machineAgent } = await setUp(
		t,
		broken.intercept,
	);
	connect(createScriptedRunner({ reply: "Lost on the way." }));
	await online(true);
	await machineAgent();

	await say(ana.client, delivery.id, "@claude try");
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

	assert.deepEqual([...broken.failed.values()], [3]);
	assert.deepEqual(outcomeOf(events, queuedRunIds(events)[0]), {
		kind: "failed",
		failure: { reason: "machine-disconnected", machineName: "Ana's laptop" },
	});
	await online(true);
});

test("a machine warns when it talks to a server over plain http beyond this computer", async () => {
	const lines: string[] = [];
	const stopped = AbortSignal.abort();
	const start = (serverUrl: string) =>
		runMachine({
			serverUrl,
			token: MachineToken.parse(`pmt_${"d".repeat(43)}`),
			workspaceDir: tempDir(),
			runners: { "claude-code": createScriptedRunner() },
			log: createLogger((line) => lines.push(line)),
			signal: stopped,
		});

	await start("http://127.0.0.1:8787");
	await start("https://pupa.example.com");
	assert.deepEqual(lines, []);
	await start("http://192.168.1.20:8787");
	assert.equal(lines.length, 1);
	assert.match(
		lines[0] ?? "",
		/"level":"warn","event":"machine.unencrypted_server"/,
	);
});

test("the machine's working directory leaves it as . in steps, replies, and failures", async (t) => {
	const { ana, delivery, workspaceDir, connect, online, machineAgent } =
		await setUp(t);
	let calls = 0;
	connect(async (request, emit) => {
		calls += 1;
		emit({ kind: "note", text: `Working in \`${request.workspaceDir}\`.` });
		if (calls > 1) throw new Error(`${request.workspaceDir}/build failed`);
		return { reply: `Saved ${request.workspaceDir}/out.txt` };
	});
	await online(true);
	await machineAgent();

	await say(ana.client, delivery.id, "@claude save");
	await say(ana.client, delivery.id, "@claude build");
	const events = await readEvents(ana.client, delivery.id, finishedRuns(2));

	assert.ok(!JSON.stringify(events).includes(workspaceDir));
	assert.deepEqual(
		events.flatMap((event) =>
			event.kind === "run.progress" ? [event.step] : [],
		),
		[
			{ kind: "note", text: "Working in `.`." },
			{ kind: "note", text: "Working in `.`." },
		],
	);
	const [saved, built] = queuedRunIds(events);
	const reply = events.find(
		(event) =>
			event.kind === "message.posted" && event.message.body.startsWith("Saved"),
	);
	assert.ok(reply?.kind === "message.posted");
	assert.equal(reply.message.body, "Saved ./out.txt");
	assert.equal(outcomeOf(events, saved)?.kind, "succeeded");
	assert.deepEqual(outcomeOf(events, built), {
		kind: "failed",
		failure: { reason: "agent", detail: "./build failed" },
	});
});

test("a machine whose sandbox cannot start fails the run for that reason", async (t) => {
	const { ana, delivery, connect, online, machineAgent } = await setUp(t);
	connect(async () => {
		throw new RunnerFailedError({
			reason: "sandbox-unavailable",
			detail: "bubblewrap is missing.",
		});
	});
	await online(true);
	await machineAgent();

	await say(ana.client, delivery.id, "@claude build it");
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

	assert.deepEqual(outcomeOf(events, queuedRunIds(events)[0]), {
		kind: "failed",
		failure: {
			reason: "sandbox-unavailable",
			detail: "bubblewrap is missing.",
		},
	});
});

test("a session revoked while its request is in flight adds no machine", async (t) => {
	const pupa = startPupa({ runner: refuseOnServer });
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const body = new TextEncoder().encode(JSON.stringify({ name: "Late" }));
	let reading = () => {};
	const read = new Promise<void>((resolve) => {
		reading = resolve;
	});
	let finish = () => {};
	const finished = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const creating = pupa.app.request(paths.machines, {
		method: "POST",
		headers: {
			cookie: ana.client.cookie ?? "",
			"content-type": "application/json",
			"content-length": String(body.length),
		},
		body: new ReadableStream<Uint8Array>(
			{
				async pull(controller) {
					reading();
					await finished;
					controller.enqueue(body);
					controller.close();
				},
			},
			{ highWaterMark: 0 },
		),
		duplex: "half",
	});
	await read;

	assert.equal((await ana.client.post(paths.logout)).status, 204);
	finish();

	await expectError(await creating, 401, "unauthenticated");
	const again = await clientFor(pupa.app).post(paths.login, {
		email: ana.user.email,
		password,
	});
	assert.deepEqual(
		await machinesOf(clientFor(pupa.app, sessionCookieOf(again))),
		[],
	);
});
