import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ApiError } from "../../packages/contract/src/errors.ts";
import type {
	RunStep,
	TimelineEvent,
} from "../../packages/contract/src/events.ts";
import { newId } from "../../packages/contract/src/ids.ts";
import {
	MachineToken,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import {
	defaultClaudePermissions,
	defaultCodexPermissions,
	runPermissions,
} from "../../packages/contract/src/permissions.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import {
	contractHeader,
	contractVersion,
	versionHeaders,
} from "../../packages/contract/src/version.ts";
import {
	AgentReadinessList,
	paths,
} from "../../packages/contract/src/web-api.ts";
import { createLogger } from "../runtime/log.ts";
import type { RunRequest } from "../runtime/runner.ts";
import { RunnerFailedError } from "../runtime/runner-failure.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import {
	addAgent,
	clientFor,
	createDelivery,
	eventually,
	expectError,
	finishedRuns,
	hasMessage,
	inviteToJoin,
	json,
	outcomeOf,
	password,
	queuedRunIds,
	readEvents,
	say,
	sessionCookieOf,
	setUpAdmin,
	startedRuns,
	startPupa,
	tempDir,
} from "../server/testing.ts";
import {
	machinesOf,
	readHeartbeat,
	refuseOnServer,
	setUp,
	waitingRunner,
} from "./machine-test-helpers.ts";
import {
	MachineOutdatedError,
	MachineReplacedError,
	MachineTokenRejectedError,
	maxFrameChars,
	runMachine,
} from "./run-machine.ts";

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

test("a machine the server no longer serves stops and says to update its code", async (t) => {
	const sent: Array<string | null> = [];
	const { connect } = await setUp(t, (request) => {
		if (new URL(request.url).pathname !== machinePaths.heartbeat) {
			return undefined;
		}
		sent.push(request.headers.get(contractHeader));
		return Response.json(
			{ error: { code: "client_outdated", message: "Update Pupa." } },
			{ status: 426 },
		);
	});
	const lines: string[] = [];
	const { running } = connect(createScriptedRunner(), {
		log: createLogger((line) => lines.push(line)),
	});

	await assert.rejects(running, MachineOutdatedError);
	assert.deepEqual(sent, [String(contractVersion.machine)]);
	assert.ok(lines.some((line) => line.includes('"machine.outdated"')));
});

test("a mention of a machine agent runs on the machine and posts its reply", async (t) => {
	const {
		ana,
		delivery,
		machine,
		workspacesRoot,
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
	assert.ok(requests[0]?.workspace.id);
	assert.equal(
		requests[0]?.workspace.rootPath,
		join(workspacesRoot, requests[0].workspace.id),
	);
	assert.equal(requests[0]?.model, "claude-haiku-5-5");
	assert.deepEqual(
		requests[0]?.permissions,
		runPermissions({
			runner: "claude-code",
			permissions: defaultClaudePermissions,
		}),
	);
	assert.ok(
		requests[0]?.prompt.endsWith(
			"Request to act on:\n@ana-lima: @claude check the laptop",
		),
	);
});

test("an agent on a stopped or revoked machine shows why and cannot be mentioned", async (t) => {
	const { ana, delivery, machine, connect, online, machineAgent } = await setUp(
		t,
		undefined,
		{ disconnectGraceMs: 200 },
	);
	const running = connect(createScriptedRunner());
	await online(true);
	const agentId = await machineAgent();
	const readiness = async () =>
		AgentReadinessList.parse(
			await json(await ana.client.get(paths.agentReadiness(delivery.id))),
		).blocked;
	const refused = async (body: string) => {
		const sent = await ana.client.post(paths.messages(delivery.id), { body });
		assert.equal(sent.status, 409);
		const { error } = ApiError.parse(await json(sent));
		assert.equal(error.code, "program_not_ready");
		return error.message;
	};
	assert.deepEqual(await readiness(), []);

	await running.stop();
	await online(false);
	const duringGrace = await ana.client.post(paths.messages(delivery.id), {
		body: "@claude hold on",
	});
	assert.equal(duringGrace.status, 201);
	await eventually(
		async () => (await readiness()).some((item) => item.state === "offline"),
		"the grace period ends",
	);
	const [offline] = await readiness();
	assert.equal(offline?.memberId, agentId);
	assert.equal(offline?.state, "offline");
	assert.match(offline?.hint ?? "", /「Ana's laptop」还没连上/);
	assert.equal(await refused("@claude anyone there?"), offline?.hint);

	assert.equal(
		(await ana.client.delete(paths.machine(machine.id))).status,
		204,
	);
	const [revoked] = await readiness();
	assert.equal(revoked?.memberId, agentId);
	assert.equal(revoked?.state, "revoked");
	assert.match(revoked?.hint ?? "", /「Ana's laptop」已经撤销/);
	assert.equal(await refused("@claude still there?"), revoked?.hint);

	const plain = await say(ana.client, delivery.id, "nobody to ask");
	const events = await readEvents(ana.client, delivery.id, hasMessage(plain));
	assert.deepEqual(
		events.flatMap((event) =>
			event.kind === "message.posted" ? [event.message.body] : [],
		),
		["@claude hold on", "nobody to ask"],
	);
	assert.equal(
		queuedRunIds(events).length,
		1,
		"only the mention from inside the grace period queued a run",
	);
});

test("a run still queued when its machine stops fails with the machine's name", async (t) => {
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
	await say(ana.client, delivery.id, "@claude then this");
	await readEvents(
		ana.client,
		delivery.id,
		(events) => queuedRunIds(events).length === 2,
	);

	await stop();
	const events = await readEvents(ana.client, delivery.id, finishedRuns(2));

	assert.deepEqual(outcomeOf(events, queuedRunIds(events)[1]), {
		kind: "failed",
		failure: { reason: "machine-offline", machineName: "Ana's laptop" },
	});
});

test("a codex job on a machine is dispatched to the codex runner", async (t) => {
	const { ana, delivery, machine, workspacesRoot, connect, online } =
		await setUp(t);
	let seen: RunRequest | undefined;
	connect(refuseOnServer, {
		runners: {
			"claude-code": refuseOnServer,
			codex: async (request, emit) => {
				seen = request;
				emit({
					kind: "tool",
					callId: "codex-1",
					tool: "command",
					summary: "npm test",
				});
				return { reply: "Codex finished the job." };
			},
		},
	});
	await online(true);
	await addAgent(
		ana.client,
		delivery.id,
		"codex",
		{
			kind: "machine",
			machineId: machine.id,
			acceptsRoomCommands: true,
		},
		{ runner: "codex", model: "gpt-6.2-sol", displayName: "Codex" },
	);

	await say(ana.client, delivery.id, "@codex ship the fix");
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

	assert.equal(seen?.model, "gpt-6.2-sol");
	assert.deepEqual(
		seen?.permissions,
		runPermissions({ runner: "codex", permissions: defaultCodexPermissions }),
	);
	assert.ok(seen?.workspace.id);
	assert.equal(
		seen?.workspace.rootPath,
		join(workspacesRoot, seen.workspace.id),
	);
	assert.match(seen?.prompt ?? "", /@codex ship the fix/);
	assert.ok(
		events.some(
			(event) =>
				event.kind === "run.progress" &&
				event.step.kind === "tool" &&
				event.step.tool === "command",
		),
	);
	assert.ok(
		events.some(
			(event) =>
				event.kind === "message.posted" &&
				event.message.body === "Codex finished the job.",
		),
	);
});

test("a machine agent starts in its workspace root inside workspacesRoot", async (t) => {
	const { ana, machine, workspacesRoot, connect, online } = await setUp(t);
	const delivery = await createDelivery(ana.client, {
		title: "Pupa",
	});

	const started: string[] = [];
	let seenRoot: string | undefined;
	connect(async (request) => {
		seenRoot = request.workspace.rootPath;
		assert.equal(
			request.workspace.rootPath,
			join(workspacesRoot, request.workspace.id),
		);
		const printed = spawnSync(
			process.execPath,
			["-e", "process.stdout.write(process.cwd())"],
			{ cwd: request.workspace.rootPath, encoding: "utf8" },
		);
		assert.equal(printed.status, 0);
		started.push(printed.stdout);
		return { reply: "Started." };
	});
	await online(true);
	await addAgent(ana.client, delivery.id, "claude", {
		kind: "machine",
		machineId: machine.id,
		acceptsRoomCommands: true,
	});

	await say(ana.client, delivery.id, "@claude look around");
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

	assert.equal(outcomeOf(events, queuedRunIds(events)[0])?.kind, "succeeded");
	assert.ok(seenRoot !== undefined);
	assert.deepEqual(started, [realpathSync(seenRoot)]);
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

test("a machine warns when it talks to a server over plain http beyond this computer", async () => {
	const lines: string[] = [];
	const stopped = AbortSignal.abort();
	const start = (serverUrl: string) => {
		const workspacesRoot = tempDir();
		return runMachine({
			serverUrl,
			token: MachineToken.parse(`pmt_${"d".repeat(43)}`),
			workspacesRoot,
			runners: { "claude-code": createScriptedRunner() },
			log: createLogger((line) => lines.push(line)),
			signal: stopped,
			childrenDir: workspacesRoot,
		});
	};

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
	const { ana, delivery, workspacesRoot, connect, online, machineAgent } =
		await setUp(t);
	let calls = 0;
	connect(async (request, emit) => {
		calls += 1;
		emit({
			kind: "note",
			text: `Working in \`${request.workspace.rootPath}\`.`,
		});
		if (calls > 1)
			throw new Error(`${request.workspace.rootPath}/build failed`);
		return { reply: `Saved ${request.workspace.rootPath}/out.txt` };
	});
	await online(true);
	await machineAgent();

	await say(ana.client, delivery.id, "@claude save");
	await say(ana.client, delivery.id, "@claude build");
	const events = await readEvents(ana.client, delivery.id, finishedRuns(2));

	assert.ok(!JSON.stringify(events).includes(workspacesRoot));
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

const progressOf = (events: TimelineEvent[]) =>
	events.flatMap((event) =>
		event.kind === "run.progress" ? [event.step] : [],
	);

test("a machine drops a pull response longer than its limit and reconnects", {
	timeout: 15_000,
}, async (t) => {
	let streams = 0;
	let pulls = 0;
	let oversizedClosed = false;
	const chunk = new TextEncoder().encode("x".repeat(maxFrameChars));
	const { connect, online } = await setUp(t, async (request) => {
		if ((await readHeartbeat(request))?.register === true) streams += 1;
		if (new URL(request.url).pathname !== machinePaths.pull) return undefined;
		pulls += 1;
		if (pulls > 1) return undefined;
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"jobs":"'));
				for (let index = 0; index < 8; index += 1) {
					controller.enqueue(chunk);
				}
			},
			cancel() {
				oversizedClosed = true;
			},
		});
		return new Response(body, {
			headers: { "content-type": "application/json" },
		});
	});

	connect(createScriptedRunner());

	await eventually(() => oversizedClosed, "the oversized pull is closed");
	await eventually(() => streams >= 2, "the machine reconnects");
	await online(true);
});

test("a machine executes an unsplit multi-job pull response whose combined prompts exceed maxFrameChars", {
	timeout: 15_000,
}, async (t) => {
	let streams = 0;
	let sentBatch = false;
	let executed = 0;
	const largePrompt = "P".repeat(1_250_000);
	const { connect, online } = await setUp(t, async (request) => {
		if ((await readHeartbeat(request))?.register === true) streams += 1;
		if (new URL(request.url).pathname !== machinePaths.pull) return undefined;
		if (sentBatch) return undefined;
		sentBatch = true;
		const jobs = Array.from({ length: 8 }, (_, index) => ({
			runId: newId.run(),
			prompt: `${largePrompt}-${index}`,
			systemPrompt: "sys",
			workspace: {
				id: newId.workspace(),
				backing: { kind: "remote-desk" as const },
				syncMode: "manual" as const,
				pullBeforeRun: false,
				pushAfterRun: false,
				remoteRevision: 0,
				artifacts: [],
			},
			agent: {
				runner: "claude-code" as const,
				model: "claude-haiku-5-5" as const,
			},
			epoch: 1,
		}));
		return new Response(
			JSON.stringify({ replaced: false, jobs, abortRunIds: [] }),
			{ headers: { "content-type": "application/json" } },
		);
	});

	connect(async ({ prompt }) => {
		assert.ok(prompt.length > 1_250_000);
		executed += 1;
		return { reply: "ok" };
	});

	await eventually(() => executed === 8, "all 8 large jobs execute");
	assert.equal(streams, 1);
	await online(true);
});

test("a machine runs at most 8 jobs at once under pull backpressure, then pulls the 9th when a slot frees", {
	timeout: 15_000,
}, async (t) => {
	const { ana, delivery, machine, connect, online } = await setUp(t);
	let active = 0;
	let peakActive = 0;
	const releases: Array<() => void> = [];
	connect(async ({ signal }, emit) => {
		active += 1;
		peakActive = Math.max(peakActive, active);
		emit({ kind: "note", text: "Working on the machine." });
		try {
			await new Promise<void>((resolve, reject) => {
				releases.push(resolve);
				signal.addEventListener("abort", () => reject(signal.reason), {
					once: true,
				});
			});
			return { reply: "Slot completed." };
		} finally {
			active -= 1;
		}
	});
	await online(true);
	const handles = Array.from({ length: 9 }, (_, index) => `worker${index}`);
	for (const handle of handles) {
		await addAgent(ana.client, delivery.id, handle, {
			kind: "machine",
			machineId: machine.id,
			acceptsRoomCommands: true,
		});
	}

	await say(
		ana.client,
		delivery.id,
		handles.map((handle) => `@${handle}`).join(" "),
	);
	await eventually(() => active === 8, "8 jobs fill all machine slots");
	const busyEvents = await readEvents(
		ana.client,
		delivery.id,
		(seen) => startedRuns(8)(seen) && progressOf(seen).length >= 8,
	);
	assert.equal(
		busyEvents.filter((event) => event.kind === "run.started").length,
		8,
	);
	assert.equal(
		busyEvents.filter((event) => event.kind === "run.finished").length,
		0,
	);

	releases.shift()?.();
	await eventually(
		() => releases.length === 8,
		"the 9th job is pulled into the freed slot",
	);
	for (const finish of releases.splice(0)) finish();

	const events = await readEvents(ana.client, delivery.id, finishedRuns(9));
	assert.equal(peakActive, 8);
	for (const runId of queuedRunIds(events)) {
		assert.equal(outcomeOf(events, runId)?.kind, "succeeded");
	}
});

test("a machine reports zero free slots at capacity and caps concurrent jobs at maxJobs", {
	timeout: 15_000,
}, async (t) => {
	const seenFreeSlots: number[] = [];
	let injectedExtra = false;
	const { ana, delivery, machine, connect, online } = await setUp(
		t,
		async (request) => {
			if (new URL(request.url).pathname !== machinePaths.pull) return undefined;
			const body = (await request.clone().json()) as { freeSlots: number };
			seenFreeSlots.push(body.freeSlots);
			if (body.freeSlots === 0 && !injectedExtra) {
				injectedExtra = true;
				return Response.json({
					replaced: false,
					abortRunIds: [],
					jobs: [
						{
							runId: newId.run(),
							prompt: "Overflow job.",
							systemPrompt: "",
							workspace: {
								id: newId.workspace(),
								backing: { kind: "remote-desk" as const },
								syncMode: "manual" as const,
								pullBeforeRun: false,
								pushAfterRun: false,
								remoteRevision: 0,
								artifacts: [],
							},
							agent: {
								runner: "claude-code",
								model: "claude-haiku-5-5",
								permissions: defaultClaudePermissions,
							},
						},
					],
				});
			}
			return undefined;
		},
	);
	let active = 0;
	let peakActive = 0;
	const releases: Array<() => void> = [];
	const { stop } = connect(async ({ signal }) => {
		active += 1;
		peakActive = Math.max(peakActive, active);
		try {
			await new Promise<void>((resolve, reject) => {
				releases.push(resolve);
				signal.addEventListener("abort", () => reject(signal.reason), {
					once: true,
				});
			});
			return { reply: "Done." };
		} finally {
			active -= 1;
		}
	});
	await online(true);
	for (let i = 0; i < 8; i += 1) {
		await addAgent(ana.client, delivery.id, `slot${i}`, {
			kind: "machine",
			machineId: machine.id,
			acceptsRoomCommands: true,
		});
	}
	await say(
		ana.client,
		delivery.id,
		Array.from({ length: 8 }, (_, i) => `@slot${i}`).join(" "),
	);
	await eventually(() => active === 8, "all 8 slots are busy");
	await eventually(
		() => seenFreeSlots.includes(0) && injectedExtra,
		"machine reported freeSlots=0 and ignored overflow job",
	);
	assert.equal(peakActive, 8);
	for (const finish of releases.splice(0)) finish();
	await readEvents(ana.client, delivery.id, finishedRuns(8));
	await stop();
});

test("a run stores its first 2000 steps from a machine, then one note", {
	timeout: 15_000,
}, async (t) => {
	const { pupa, ana, delivery, connect, online, machineAgent } = await setUp(t);
	const steps = Array.from(
		{ length: 2005 },
		(_, index): RunStep => ({ kind: "note", text: `Step ${index}` }),
	);
	connect(async (_request, emit) => {
		for (const step of steps) emit(step);
		return { reply: "Done after many steps." };
	});
	await online(true);
	await machineAgent();

	await say(ana.client, delivery.id, "@claude take many steps");
	await eventually(
		() => pupa.logged.some((entry) => entry.event === "run.finished"),
		"the run finishes",
	);
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

	const shown = progressOf(events);
	assert.equal(shown.length, 2001);
	assert.deepEqual(shown.slice(0, 2000), steps.slice(0, 2000));
	assert.match(
		shown[2000]?.kind === "note" ? shown[2000].text : "",
		/not shown/,
	);
	assert.equal(outcomeOf(events, queuedRunIds(events)[0])?.kind, "succeeded");
});

test("a step batch whose acknowledgement was lost is recorded once", {
	timeout: 15_000,
}, async (t) => {
	let lost = 0;
	const { ana, delivery, connect, online, machineAgent } = await setUp(
		t,
		(request, app) => {
			const { pathname } = new URL(request.url);
			if (request.method !== "POST" || !pathname.endsWith("/steps")) {
				return undefined;
			}
			if (lost > 0) return undefined;
			lost += 1;
			return (async () => {
				assert.equal((await app.fetch(request)).status, 204);
				return new Response(null, { status: 503 });
			})();
		},
	);
	const steps: RunStep[] = [{ kind: "note", text: "Said once." }];
	connect(createScriptedRunner({ steps, reply: "Done." }));
	await online(true);
	await machineAgent();

	await say(ana.client, delivery.id, "@claude say it once");
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

	assert.equal(lost, 1);
	assert.deepEqual(progressOf(events), steps);
});

test("a session revoked while its request is in flight adds no machine", async (t) => {
	const pupa = await startPupa({ runner: refuseOnServer });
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
			...versionHeaders("web"),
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

test("a machine does not take an agent until the program check finishes", async (t) => {
	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const { ana, delivery, machine, connect, online, machineAgent } =
		await setUp(t);
	connect(createScriptedRunner({ reply: "Ready now." }), {
		probe: (signal) =>
			new Promise((resolve, reject) => {
				const finish = () => resolve(readyReport());
				if (signal.aborted) {
					reject(signal.reason);
					return;
				}
				gate.then(finish, reject);
				signal.addEventListener("abort", () => reject(signal.reason), {
					once: true,
				});
			}),
	});

	await eventually(async () => {
		const listed = (await machinesOf(ana.client)).find(
			(item) => item.id === machine.id,
		);
		return (
			listed?.online === true &&
			listed.programs["claude-code"].state === "checking" &&
			listed.programs.codex.state === "checking"
		);
	}, "the machine is online and still checking its programs");
	const blocked = await ana.client.post(paths.agents(delivery.id), {
		handle: "claude",
		displayName: "claude",
		model: "claude-haiku-5-5",
		host: {
			kind: "machine",
			machineId: machine.id,
			acceptsRoomCommands: true,
		},
	});
	assert.equal(blocked.status, 409);
	assert.match(ApiError.parse(await json(blocked)).error.message, /正在检查/);

	release();
	await online(true);
	await machineAgent();
	await say(ana.client, delivery.id, "@claude hello");
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));
	assert.equal(outcomeOf(events, queuedRunIds(events)[0])?.kind, "succeeded");
});

test("only a program the machine reported as usable can be added or mentioned", async (t) => {
	const { ana, delivery, machine, connect, online } = await setUp(t);
	const calls: string[] = [];
	connect(
		async () => {
			calls.push("claude");
			return { reply: "Claude ran." };
		},
		{
			probe: async () => ({
				...readyReport(),
				codex: {
					installed: false,
					loggedIn: false,
					hint: "没有安装 Codex。请先安装 Codex CLI，然后重新连接这台机器。",
				},
			}),
		},
	);
	await online(true);

	await addAgent(ana.client, delivery.id, "claude", {
		kind: "machine",
		machineId: machine.id,
		acceptsRoomCommands: true,
	});
	const codex = await ana.client.post(paths.agents(delivery.id), {
		handle: "codex",
		displayName: "Codex",
		runner: "codex",
		model: "gpt-6.2-sol",
		host: {
			kind: "machine",
			machineId: machine.id,
			acceptsRoomCommands: true,
		},
	});
	assert.equal(codex.status, 409);
	assert.match(
		ApiError.parse(await json(codex)).error.message,
		/没有安装 Codex/,
	);

	await say(ana.client, delivery.id, "@claude hello");
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));
	assert.equal(outcomeOf(events, queuedRunIds(events)[0])?.kind, "succeeded");
	assert.deepEqual(calls, ["claude"]);
});

test("a later check of the programs that fails or times out keeps the connection and what was usable", async (t) => {
	let connections = 0;
	const { ana, connect, online } = await setUp(t, async (request) => {
		if ((await readHeartbeat(request))?.register) connections += 1;
		return undefined;
	});
	const notUsable = { installed: true, loggedIn: false, hint: "Not usable." };
	const checks = [
		async () => readyReport(),
		async () => {
			throw new Error("no more processes");
		},
		async () => ({
			...readyReport(),
			"claude-code": { ...notUsable, problem: "timeout" as const },
			codex: { ...notUsable, problem: "logged-out" as const },
		}),
	];
	let asked = Promise.withResolvers<void>();
	connect(refuseOnServer, {
		probe: async () => {
			asked = Promise.withResolvers();
			const check = checks.shift();
			assert.ok(check !== undefined);
			return check();
		},
		untilRecheck: () => asked.promise,
	});
	await online(true);

	asked.resolve();
	await eventually(() => checks.length === 1, "the second check failed");
	asked.resolve();
	await eventually(
		async () =>
			(await machinesOf(ana.client))[0]?.programs.codex.state === "not-ready",
		"the third check is reported",
	);
	const [machine] = await machinesOf(ana.client);
	assert.equal(machine?.programs["claude-code"].state, "ready");
	assert.equal(connections, 1);
});

test("mentioning an agent whose program is no longer usable does not send the job", async (t) => {
	const { ana, delivery, connect, online, machineAgent } = await setUp(t);
	const first = connect(createScriptedRunner({ reply: "once" }));
	await online(true);
	await machineAgent();
	await first.stop();
	await online(false);

	const calls: string[] = [];
	connect(
		async () => {
			calls.push("ran");
			return { reply: "should not run" };
		},
		{
			probe: async () => ({
				...readyReport(),
				"claude-code": {
					installed: true,
					loggedIn: false,
					hint: "Claude Code 还没登录。请在这台电脑上登录后再重新连接。",
				},
			}),
		},
	);
	await eventually(async () => {
		const listed = await machinesOf(ana.client);
		return listed.some(
			(item) =>
				item.online && item.programs["claude-code"].state === "not-ready",
		);
	}, "the reconnected machine reports Claude Code logged out");

	const sent = await ana.client.post(paths.messages(delivery.id), {
		body: "@claude again",
	});
	assert.equal(sent.status, 409);
	assert.match(ApiError.parse(await json(sent)).error.message, /还没登录/);
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.deepEqual(calls, []);
});

test("stopping the machine aborts a child that was left running", async (t) => {
	let started = false;
	let aborted = false;
	const { connect, online, machineAgent, ana, delivery, dropConnections } =
		await setUp(t, undefined, { disconnectGraceMs: 5_000 });
	const machine = connect(
		async (request) => {
			started = true;
			request.signal.addEventListener("abort", () => {
				aborted = true;
			});
			await new Promise((resolve) => setTimeout(resolve, 5_000));
			return { reply: "不该写完" };
		},
		{ graceMs: 5_000 },
	);
	await online(true);
	await machineAgent();
	await say(ana.client, delivery.id, "@claude 停");
	await eventually(async () => started, "the child started");
	dropConnections();
	await machine.stop();
	assert.equal(aborted, true);
});
