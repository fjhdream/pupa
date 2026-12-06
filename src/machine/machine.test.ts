import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Http2Bindings, HttpBindings } from "@hono/node-server";
import { Hono } from "hono";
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
	MachineList,
	paths,
} from "../../packages/contract/src/web-api.ts";
import { createLogger, type Logger } from "../runtime/log.ts";
import type { AgentRunner, Runners, RunRequest } from "../runtime/runner.ts";
import { RunnerFailedError } from "../runtime/runner-failure.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import {
	cloneDatabase,
	holdEvents,
	storedEventsWith,
} from "../server/test-postgres.ts";
import {
	addAgent,
	type Client,
	clientFor,
	createDelivery,
	createMachine,
	eventually,
	expectError,
	finishedRuns,
	hasMessage,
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
	startedRuns,
	startPupa,
	tempDir,
} from "../server/testing.ts";
import {
	MachineOutdatedError,
	MachineReplacedError,
	MachineTokenRejectedError,
	maxFrameChars,
	runMachine,
} from "./run-machine.ts";

const refuseOnServer: AgentRunner = async () => {
	throw new Error("This agent must not run on the server.");
};

const machinesOf = async (client: Client) =>
	MachineList.parse(await json(await client.get(paths.machines))).machines;

const readHeartbeat = async (request: Request) => {
	if (new URL(request.url).pathname !== machinePaths.heartbeat) {
		return undefined;
	}
	return (await request
		.clone()
		.json()
		.catch(() => undefined)) as
		| {
				register?: boolean;
				runs?: { runId: string; phase: "alive" | "exited" }[];
		  }
		| undefined;
};

const setUp = async (
	t: { after(fn: () => Promise<void>): void },
	intercept?: (
		request: Request,
		app: Hono,
		env: HttpBindings | Http2Bindings,
	) => Response | undefined | Promise<Response | undefined>,
	limits?: { disconnectGraceMs?: number },
) => {
	const pupa = await startPupa({
		runner: refuseOnServer,
		limits: { disconnectGraceMs: 200, ...limits },
	});
	const server = await listen(pupa.app, (request, env) =>
		intercept?.(request, pupa.app, env),
	);
	const stops: Array<() => Promise<void>> = [];
	t.after(async () => {
		const stopping = Promise.all(stops.map((stop) => stop()));
		server.close();
		await stopping;
		await pupa.close();
	});
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const created = await createMachine(ana.client, "Ana's laptop");
	const workspacesRoot = tempDir();
	const connect = (
		runner: AgentRunner,
		{
			token = created.token,
			log = quietLog,
			runners,
			probe = async () => readyReport(),
			graceMs,
		}: {
			token?: MachineToken;
			log?: Logger;
			runners?: Runners;
			probe?: (signal: AbortSignal) => Promise<ReturnType<typeof readyReport>>;
			graceMs?: number;
		} = {},
	) => {
		const stopping = new AbortController();
		const running = runMachine({
			serverUrl: server.url,
			token,
			workspacesRoot,
			runners: runners ?? { "claude-code": runner },
			log,
			signal: stopping.signal,
			retryDelaysMs: [5, 5],
			probe,
			graceMs,
			childrenDir: workspacesRoot,
		});
		running.catch(() => {});
		const stop = async () => {
			stopping.abort();
			await running.catch(() => {});
		};
		stops.push(stop);
		return { running, stop };
	};
	const online = (expected: boolean, client = ana.client) =>
		eventually(
			async () => {
				const machine = (await machinesOf(client)).find(
					(candidate) => candidate.id === created.machine.id,
				);
				if (machine === undefined || machine.online !== expected) return false;
				return !expected || machine.programs["claude-code"].state === "ready";
			},
			`the machine is ${expected ? "online and ready" : "offline"}`,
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
		workspacesRoot,
		connect,
		online,
		machineAgent,
		server,
		dropConnections: server.dropConnections,
	};
};

describe("machine", { concurrency: 4 }, () => {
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
		assert.ok(
			joined?.kind === "member.joined" && joined.member.kind === "agent",
		);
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
		const { ana, delivery, machine, connect, online, machineAgent } =
			await setUp(t);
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
		const { ana, delivery, connect, online, machineAgent } = await setUp(t);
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

	test("a finished result is posted until the server accepts it, and the work is not run again", async (t) => {
		const flaky = failing(/\/result$/, 6);
		let runs = 0;
		const { ana, delivery, connect, online, machineAgent } = await setUp(
			t,
			flaky.intercept,
		);
		connect(async () => {
			runs += 1;
			return { reply: "终于交上了。" };
		});
		await online(true);
		await machineAgent();

		await say(ana.client, delivery.id, "@claude try");
		const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

		assert.equal(runs, 1);
		assert.deepEqual([...flaky.failed.values()], [6]);
		assert.equal(outcomeOf(events, queuedRunIds(events)[0])?.kind, "succeeded");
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
				event.kind === "message.posted" &&
				event.message.body.startsWith("Saved"),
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

	const resultPath = /^\/api\/machine\/jobs\/[^/]+\/result$/;

	const refusing = (status: number, times: number) => {
		let refused = 0;
		return {
			refused: () => refused,
			intercept: (request: Request) => {
				const { pathname } = new URL(request.url);
				if (request.method !== "POST" || !resultPath.test(pathname)) {
					return undefined;
				}
				if (refused >= times) return undefined;
				refused += 1;
				return Response.json(
					{ error: { code: "invalid_request", message: "Refused." } },
					{ status },
				);
			},
		};
	};

	test("a reply too long to send is cut at a character boundary and posted", {
		timeout: 15_000,
	}, async (t) => {
		const { ana, delivery, connect, online, machineAgent } = await setUp(t);
		const reply = `${"🙂".repeat(40_000)}${"ü".repeat(100_000)}`;
		connect(async () => ({ reply }));
		await online(true);
		await machineAgent();

		await say(ana.client, delivery.id, "@claude write a lot");
		const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

		const outcome = outcomeOf(events, queuedRunIds(events)[0]);
		assert.ok(outcome?.kind === "succeeded");
		const posted = events.find(
			(event) =>
				event.kind === "message.posted" &&
				event.message.id === outcome.replyMessageId,
		);
		assert.ok(posted?.kind === "message.posted");
		const body = posted.message.body;
		const lastLine = body.slice(body.lastIndexOf("\n") + 1);
		assert.match(lastLine, /cut/i);
		const kept = body.slice(0, body.lastIndexOf("\n")).trimEnd();
		assert.ok(reply.startsWith(kept));
		assert.ok(kept.isWellFormed());
		assert.ok(Buffer.byteLength(body) <= 128 * 1024);
		assert.ok(Buffer.byteLength(kept) > 100 * 1024);
	});

	test("a result the server refuses is replaced by a failure that names the refusal", {
		timeout: 15_000,
	}, async (t) => {
		const refuse = refusing(413, 1);
		const { ana, delivery, connect, online, machineAgent } = await setUp(
			t,
			refuse.intercept,
		);
		connect(createScriptedRunner({ reply: "Too big, say." }));
		await online(true);
		await machineAgent();

		await say(ana.client, delivery.id, "@claude try");
		const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

		assert.equal(refuse.refused(), 1);
		const outcome = outcomeOf(events, queuedRunIds(events)[0]);
		assert.ok(outcome?.kind === "failed" && outcome.failure.reason === "agent");
		assert.match(outcome.failure.detail, /refused/);
		assert.match(outcome.failure.detail, /413/);
	});

	test("a machine whose result and its failure are both refused reconnects, so the run fails instead of hanging", {
		timeout: 15_000,
	}, async (t) => {
		const refuse = refusing(400, Number.POSITIVE_INFINITY);
		const { ana, delivery, connect, online, machineAgent } = await setUp(
			t,
			refuse.intercept,
		);
		connect(createScriptedRunner({ reply: "Refused on the way." }));
		await online(true);
		await machineAgent();

		await say(ana.client, delivery.id, "@claude try");
		const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

		assert.equal(refuse.refused(), 2);
		assert.deepEqual(outcomeOf(events, queuedRunIds(events)[0]), {
			kind: "failed",
			failure: { reason: "machine-disconnected", machineName: "Ana's laptop" },
		});
		await online(true);
	});

	for (const [what, notFound] of [
		["a page", () => new Response("<h1>Not Found</h1>", { status: 404 })],
		["JSON", () => Response.json({ message: "No route." }, { status: 404 })],
	] as const) {
		test(`a 404 with ${what} from something other than Pupa is a refusal, so the run fails instead of hanging`, {
			timeout: 15_000,
		}, async (t) => {
			let refused = 0;
			let streams = 0;
			const { ana, delivery, connect, online, machineAgent } = await setUp(
				t,
				async (request) => {
					const { pathname } = new URL(request.url);
					if ((await readHeartbeat(request))?.register === true) streams += 1;
					if (request.method !== "POST" || !resultPath.test(pathname)) {
						return undefined;
					}
					refused += 1;
					return notFound();
				},
			);
			connect(createScriptedRunner({ reply: "Lost behind a proxy." }));
			await online(true);
			await machineAgent();

			await say(ana.client, delivery.id, "@claude try");
			await eventually(() => streams === 2, "the machine reconnects");
			const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

			assert.equal(refused, 2);
			assert.deepEqual(outcomeOf(events, queuedRunIds(events)[0]), {
				kind: "failed",
				failure: {
					reason: "machine-disconnected",
					machineName: "Ana's laptop",
				},
			});
		});
	}

	test("a result Pupa answers with its own 404 is settled, and the machine stays connected", {
		timeout: 15_000,
	}, async (t) => {
		let lost = 0;
		let streams = 0;
		const { ana, delivery, connect, online, machineAgent } = await setUp(
			t,
			async (request, app) => {
				const { pathname } = new URL(request.url);
				if ((await readHeartbeat(request))?.register === true) streams += 1;
				if (request.method !== "POST" || !resultPath.test(pathname)) {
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
		const lines: string[] = [];
		connect(createScriptedRunner({ reply: "Arrived once." }), {
			log: createLogger((line) => lines.push(line)),
		});
		await online(true);
		await machineAgent();

		await say(ana.client, delivery.id, "@claude try");
		const events = await readEvents(ana.client, delivery.id, finishedRuns(1));
		await eventually(
			() => lines.some((line) => line.includes("machine.post_not_awaited")),
			"the retry meets Pupa's 404",
		);

		assert.equal(outcomeOf(events, queuedRunIds(events)[0])?.kind, "succeeded");
		assert.equal(streams, 1);
		assert.equal(
			lines.some((line) => line.includes("machine.result_undelivered")),
			false,
		);
	});

	test("a machine follows no redirect from the server", {
		timeout: 15_000,
	}, async (t) => {
		const reached: string[] = [];
		const decoy = await listen(new Hono(), (request) => {
			reached.push(`${request.method} ${new URL(request.url).pathname}`);
			return new Response(null, { status: 503 });
		});
		t.after(() => decoy.close());
		let streams = 0;
		const { ana, delivery, connect, online, machineAgent } = await setUp(
			t,
			(request) => {
				const { pathname } = new URL(request.url);
				const redirect = () =>
					new Response(null, {
						status: 307,
						headers: { location: `${decoy.url}${pathname}` },
					});
				if (pathname === machinePaths.heartbeat) {
					streams += 1;
					return streams === 1 ? redirect() : undefined;
				}
				return resultPath.test(pathname) ? redirect() : undefined;
			},
		);
		const lines: string[] = [];
		connect(createScriptedRunner({ reply: "Sent nowhere else." }), {
			log: createLogger((line) => lines.push(line)),
			graceMs: 500,
		});
		await online(true);
		await machineAgent();

		await say(ana.client, delivery.id, "@claude try");
		const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

		assert.deepEqual(reached, []);
		for (const event of ["machine.connect_failed", "machine.post_failed"]) {
			assert.ok(
				lines.some(
					(line) =>
						line.includes(`"event":"${event}"`) &&
						line.includes("unexpected redirect"),
				),
				`${event} names the redirect`,
			);
		}
		assert.deepEqual(outcomeOf(events, queuedRunIds(events)[0]), {
			kind: "failed",
			failure: { reason: "machine-disconnected", machineName: "Ana's laptop" },
		});
	});

	test("a result that never lands fails on the original grace and is not run again", {
		timeout: 50_000,
	}, async (t) => {
		let calls = 0;
		let blockResult = true;
		const started = Date.now();
		const { ana, delivery, connect, online, machineAgent } = await setUp(
			t,
			(request) => {
				const { pathname } = new URL(request.url);
				if (
					blockResult &&
					request.method === "POST" &&
					resultPath.test(pathname)
				) {
					return new Response(null, { status: 503 });
				}
				return undefined;
			},
			{ disconnectGraceMs: 8_000 },
		);
		connect(
			async () => {
				calls += 1;
				return { reply: "做完了" };
			},
			{ graceMs: 400 },
		);
		await online(true);
		await machineAgent();
		await say(ana.client, delivery.id, "@claude 交不回");
		const events = await readEvents(ana.client, delivery.id, finishedRuns(1));
		blockResult = false;
		const elapsed = Date.now() - started;
		assert.ok(
			elapsed > 5_000 && elapsed < 20_000,
			`the run failed after ${elapsed}ms`,
		);
		assert.equal(calls, 1);
		assert.equal(
			events.some(
				(event) => event.kind === "run.resumed" && event.reran === true,
			),
			false,
		);
		assert.equal(JSON.stringify(events).includes("可能会再做一遍"), false);
		assert.deepEqual(outcomeOf(events, queuedRunIds(events)[0]), {
			kind: "failed",
			failure: { reason: "machine-disconnected", machineName: "Ana's laptop" },
		});
	});

	test("held claims that keep failing drop the socket and the local grace stops the child", {
		timeout: 15_000,
	}, async (t) => {
		let calls = 0;
		let held = 0;
		let streams = 0;
		let aborted = false;
		const lines: string[] = [];
		const { ana, delivery, connect, online, machineAgent, dropConnections } =
			await setUp(
				t,
				async (request) => {
					const hb = await readHeartbeat(request);
					if (hb?.register === true) {
						streams += 1;
						if ((hb.runs?.length ?? 0) > 0) {
							held += 1;
							return new Response(null, { status: 503 });
						}
					}
					return undefined;
				},
				{ disconnectGraceMs: 2_200 },
			);
		connect(
			async (request) => {
				calls += 1;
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
			{
				graceMs: 1_600,
				log: createLogger((line) => lines.push(line)),
			},
		);
		await online(true);
		await machineAgent();
		await say(ana.client, delivery.id, "@claude 认领失败");
		await eventually(async () => calls === 1, "the child started");
		const open = streams;
		dropConnections();
		await eventually(async () => held >= 3, "the claim was retried");
		await eventually(
			async () => streams > open,
			"the socket dropped and reconnected",
		);
		await eventually(
			async () => lines.some((line) => line.includes("machine.grace_elapsed")),
			"the local grace dropped the connection",
		);
		await eventually(async () => aborted, "the local grace stopped the child");
		const events = await readEvents(ana.client, delivery.id, finishedRuns(1));
		assert.equal(calls, 1);
		assert.deepEqual(outcomeOf(events, queuedRunIds(events)[0]), {
			kind: "failed",
			failure: { reason: "machine-disconnected", machineName: "Ana's laptop" },
		});
	});

	test("a one-off held failure is retried before the exited run can be sent again", async (t) => {
		let calls = 0;
		let held = 0;
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let allowResult = false;
		const { ana, delivery, connect, online, machineAgent, dropConnections } =
			await setUp(
				t,
				async (request) => {
					const { pathname } = new URL(request.url);
					const hb = await readHeartbeat(request);
					if (hb?.register === true && (hb.runs?.length ?? 0) > 0) {
						held += 1;
						if (held === 1) return new Response(null, { status: 503 });
					}
					if (
						!allowResult &&
						request.method === "POST" &&
						resultPath.test(pathname)
					) {
						return new Response(null, { status: 503 });
					}
					return undefined;
				},
				{ disconnectGraceMs: 30_000 },
			);
		connect(
			async () => {
				calls += 1;
				await gate;
				return { reply: "一次" };
			},
			{ graceMs: 30_000 },
		);
		await online(true);
		await machineAgent();
		await say(ana.client, delivery.id, "@claude 认领");
		await eventually(async () => calls === 1, "the child started");
		dropConnections();
		release();
		await eventually(async () => held >= 2, "the claim was retried");
		allowResult = true;
		const events = await readEvents(ana.client, delivery.id, finishedRuns(1));
		assert.equal(calls, 1);
		assert.equal(outcomeOf(events, queuedRunIds(events)[0])?.kind, "succeeded");
		await online(true);
	});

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
				if (new URL(request.url).pathname !== machinePaths.pull)
					return undefined;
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
		const { pupa, ana, delivery, connect, online, machineAgent } =
			await setUp(t);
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

	test("a dropped socket keeps the child, then delivers its steps and result once", async (t) => {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { ana, delivery, connect, online, machineAgent, dropConnections } =
			await setUp(t, undefined, { disconnectGraceMs: 5_000 });
		let runs = 0;
		connect(async (_request, emit) => {
			runs += 1;
			emit({ kind: "note", text: "写到一半" });
			await gate;
			return { reply: "写完了" };
		});
		await online(true);
		await machineAgent();
		const reading = readEvents(ana.client, delivery.id, (events) =>
			events.some(
				(event) =>
					event.kind === "run.progress" &&
					event.step.kind === "note" &&
					event.step.text === "写到一半",
			),
		);
		await say(ana.client, delivery.id, "@claude 继续");
		await reading;
		dropConnections();
		release();
		const events = await readEvents(ana.client, delivery.id, finishedRuns(1));
		assert.equal(runs, 1);
		assert.deepEqual(
			events.flatMap((event) =>
				event.kind === "run.progress" ? [event.step] : [],
			),
			[{ kind: "note", text: "写到一半" }],
		);
		assert.equal(outcomeOf(events, queuedRunIds(events)[0])?.kind, "succeeded");
	});

	test("a child that exits while the socket is down still delivers its result once", async (t) => {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { ana, delivery, connect, online, machineAgent, dropConnections } =
			await setUp(t, undefined, { disconnectGraceMs: 5_000 });
		let runs = 0;
		connect(async () => {
			runs += 1;
			await gate;
			return { reply: "断开时写完了" };
		});
		await online(true);
		await machineAgent();
		const reading = readEvents(ana.client, delivery.id, startedRuns(1));
		await say(ana.client, delivery.id, "@claude 收尾");
		await reading;
		dropConnections();
		release();
		const events = await readEvents(ana.client, delivery.id, finishedRuns(1));
		assert.equal(runs, 1);
		assert.equal(outcomeOf(events, queuedRunIds(events)[0])?.kind, "succeeded");
	});

	const halfway: RunStep = { kind: "note", text: "写到一半" };
	const nearlyDone: RunStep = { kind: "note", text: "快写完了" };

	// Sends a step, waits for the gate, then sends the rest and replies.
	const gatedRunner = (rest: readonly RunStep[] = [nearlyDone]) => {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const seen = { runs: 0, returned: false };
		const runner: AgentRunner = async (request, emit) => {
			seen.runs += 1;
			emit(halfway);
			const stopped = new Promise<void>((resolve) => {
				request.signal.addEventListener("abort", () => resolve(), {
					once: true,
				});
			});
			await Promise.race([gate, stopped]);
			if (request.signal.aborted) return { reply: "停了" };
			for (const step of rest) emit(step);
			seen.returned = true;
			return { reply: "写完了" };
		};
		return { runner, release, seen };
	};

	// The server dies at this instant. Its database keeps what it held then, and
	// no request reaches it again.
	const crash = async (
		pupa: { databaseUrl: string },
		server: { close(): void },
	) => {
		const databaseUrl = await cloneDatabase(pupa.databaseUrl);
		server.close();
		return databaseUrl;
	};

	// A new server opens what the crash left, at the address the machine knows.
	const restart = async (
		t: { after(fn: () => Promise<void>): void },
		databaseUrl: string,
		url: string,
		cookie: string | undefined,
	) => {
		const pupa = await startPupa({
			runner: refuseOnServer,
			databaseUrl,
			limits: { disconnectGraceMs: 30_000 },
		});
		const server = await listen(pupa.app, undefined, Number(new URL(url).port));
		t.after(async () => {
			server.close();
			await pupa.close();
		});
		return clientFor(pupa.app, cookie);
	};

	const assertRanOnce = (
		events: TimelineEvent[],
		runs: number,
		steps: readonly RunStep[] = [halfway, nearlyDone],
	) => {
		const replies = events.flatMap((event) =>
			event.kind === "message.posted" && event.message.body === "写完了"
				? [event.message.id]
				: [],
		);
		assert.deepEqual(
			{
				runs,
				steps: events.flatMap((event) =>
					event.kind === "run.progress" ? [event.step] : [],
				),
				outcome: outcomeOf(events, queuedRunIds(events)[0]),
				replies: replies.length,
				reran: events.some(
					(event) => event.kind === "run.resumed" && event.reran,
				),
			},
			{
				runs: 1,
				steps,
				outcome: { kind: "succeeded", replyMessageId: replies[0] },
				replies: 1,
				reran: false,
			},
		);
	};

	const sentHalfway = (events: TimelineEvent[]) =>
		events.some(
			(event) =>
				event.kind === "run.progress" &&
				event.step.kind === "note" &&
				event.step.text === halfway.text,
		);

	test("a server restart keeps a running child, then delivers its steps and result once", async (t) => {
		const { runner, release, seen } = gatedRunner();
		const { pupa, server, ana, delivery, connect, online, machineAgent } =
			await setUp(t, undefined, { disconnectGraceMs: 30_000 });
		connect(runner);
		await online(true);
		await machineAgent();
		const reading = readEvents(ana.client, delivery.id, sentHalfway);
		await say(ana.client, delivery.id, "@claude 继续");
		await reading;
		const databaseUrl = await crash(pupa, server);
		const client = await restart(t, databaseUrl, server.url, ana.client.cookie);
		await online(true, client);
		release();
		const events = await readEvents(client, delivery.id, finishedRuns(1));
		assertRanOnce(events, seen.runs);
	});

	test("a child that finishes while the server restarts delivers its steps and result once", async (t) => {
		const { runner, release, seen } = gatedRunner();
		const { pupa, server, ana, delivery, connect, online, machineAgent } =
			await setUp(t, undefined, { disconnectGraceMs: 30_000 });
		connect(runner);
		await online(true);
		await machineAgent();
		const reading = readEvents(ana.client, delivery.id, sentHalfway);
		await say(ana.client, delivery.id, "@claude 收尾");
		await reading;
		const databaseUrl = await crash(pupa, server);
		release();
		await eventually(
			async () => seen.returned,
			"the child returned while the server was down",
		);
		const client = await restart(t, databaseUrl, server.url, ana.client.cookie);
		const events = await readEvents(client, delivery.id, finishedRuns(1));
		assertRanOnce(events, seen.runs);
	});

	// Where the server dies while it handles one post from the machine.
	const deaths = [
		"before it commits the post",
		"after it commits the post, before it answers",
		"after it answers",
	] as const;

	const posts = {
		steps: {
			name: "a step batch",
			rest: [nearlyDone],
			stored: nearlyDone.text,
		},
		result: { name: "a result", rest: [], stored: '"kind":"run.finished"' },
	} as const;

	for (const [post, { name, rest, stored }] of Object.entries(posts)) {
		for (const death of deaths) {
			test(`${name} is stored once when the server dies ${death}`, async (t) => {
				const { runner, release, seen } = gatedRunner(rest);
				// Once dead, the server answers nothing, and its database keeps what
				// it had committed by then.
				let dead = false;
				let died: Promise<string> | undefined;
				const silence = new Promise<Response>(() => {});
				const die = async () => {
					dead = true;
					const databaseUrl = await cloneDatabase(pupa.databaseUrl);
					server.close();
					return databaseUrl;
				};
				let armed = false;
				const { pupa, server, ana, delivery, connect, online, machineAgent } =
					await setUp(
						t,
						async (request, app, env) => {
							if (dead) return silence;
							const target =
								armed &&
								request.method === "POST" &&
								new URL(request.url).pathname.endsWith(`/${post}`);
							if (target) armed = false;
							if (target && death === deaths[0]) {
								const held = await holdEvents(pupa.databaseUrl);
								const answer = app.fetch(request, env);
								died = (async () => {
									await eventually(held.blocking, "the post waits to commit");
									const databaseUrl = await die();
									await held.release();
									return databaseUrl;
								})();
								const response = await answer;
								return dead ? silence : response;
							}
							const response = await app.fetch(request, env);
							if (target && death === deaths[1]) {
								await eventually(
									async () =>
										(await storedEventsWith(pupa.databaseUrl, stored)) > 0,
									"the post is committed",
								);
								died = die();
								return silence;
							}
							if (target && death === deaths[2]) {
								env.outgoing.once("finish", () => {
									died = die();
								});
							}
							return dead ? silence : response;
						},
						{ disconnectGraceMs: 30_000 },
					);
				connect(runner);
				await online(true);
				await machineAgent();
				const reading = readEvents(ana.client, delivery.id, sentHalfway);
				await say(ana.client, delivery.id, "@claude 写完");
				await reading;
				armed = true;
				release();
				await eventually(async () => died !== undefined, "the server dies");
				const client = await restart(
					t,
					await (died ?? Promise.reject(new Error("the server never died"))),
					server.url,
					ana.client.cookie,
				);
				const events = await readEvents(client, delivery.id, finishedRuns(1));
				assertRanOnce(events, seen.runs, [halfway, ...rest]);
			});
		}
	}

	test("two copies of a step batch in flight at once are stored once", async (t) => {
		const { runner, release, seen } = gatedRunner();
		let armed = false;
		const { pupa, ana, delivery, connect, online, machineAgent } = await setUp(
			t,
			async (request, app, env) => {
				if (
					!armed ||
					request.method !== "POST" ||
					!new URL(request.url).pathname.endsWith("/steps")
				) {
					return app.fetch(request, env);
				}
				armed = false;
				const held = await holdEvents(pupa.databaseUrl);
				const copy = request.clone();
				const first = app.fetch(request, env);
				const second = app.fetch(copy, env);
				await eventually(held.blocking, "the first copy waits to commit");
				await held.release();
				const [answer] = await Promise.all([first, second]);
				return answer;
			},
			{ disconnectGraceMs: 30_000 },
		);
		connect(runner);
		await online(true);
		await machineAgent();
		const reading = readEvents(ana.client, delivery.id, sentHalfway);
		await say(ana.client, delivery.id, "@claude 写完");
		await reading;
		armed = true;
		release();
		const events = await readEvents(ana.client, delivery.id, finishedRuns(1));
		assertRanOnce(events, seen.runs);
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
				lines.filter((line) => line.includes("machine.reconnecting")).length >=
				3,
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
		const claimed: string[] = [];
		let started = false;
		let aborted = false;
		const { ana, delivery, connect, online, machineAgent, dropConnections } =
			await setUp(
				t,
				async (request) => {
					const hb = await readHeartbeat(request);
					if (hb !== undefined) {
						for (const run of hb.runs ?? []) claimed.push(run.runId);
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
				await new Promise((resolve) => {
					request.signal.addEventListener("abort", () => resolve(undefined), {
						once: true,
					});
				});
				return { reply: "不该写完" };
			},
			{ graceMs: 400 },
		);
		await online(true);
		await machineAgent();
		const reading = readEvents(ana.client, delivery.id, startedRuns(1));
		await say(ana.client, delivery.id, "@claude 中止");
		await eventually(async () => started, "the child started");
		const runId = queuedRunIds(await reading)[0];
		assert.ok(runId);
		dropConnections();
		await eventually(async () => aborted, "the grace aborted the child");
		await online(true);
		assert.equal(claimed.includes(runId), false);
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
		const cancelled = await ana.client.post(
			paths.cancelRun(delivery.id, runId),
		);
		assert.equal(cancelled.status, 202);
		await eventually(async () => aborted, "the child stopped after cancel");
	});

	test("retry queues a failed run once, and only its owner can ask the machine to hurry", async (t) => {
		let calls = 0;
		const {
			pupa,
			ana,
			delivery,
			connect,
			online,
			machineAgent,
			token,
			machine,
		} = await setUp(t);
		connect(async (request) => {
			calls += 1;
			if (calls > 1) {
				await new Promise((resolve) => {
					request.signal.addEventListener("abort", () => resolve(undefined), {
						once: true,
					});
				});
			}
			throw new Error("boom");
		});
		await online(true);
		await machineAgent();
		const missing = await ana.client.post(
			paths.retryRun(delivery.id, newId.run()),
		);
		assert.equal(missing.status, 404);

		await say(ana.client, delivery.id, "@claude 失败");
		const failed = await readEvents(ana.client, delivery.id, finishedRuns(1));
		const runId = queuedRunIds(failed)[0];
		assert.ok(runId);
		const [first, second] = await Promise.all([
			ana.client.post(paths.retryRun(delivery.id, runId)),
			ana.client.post(paths.retryRun(delivery.id, runId)),
		]);
		assert.equal(first.status, 202);
		assert.equal(second.status, 202);
		const marker = await say(ana.client, delivery.id, "标记");
		const queued = await readEvents(
			ana.client,
			delivery.id,
			hasMessage(marker),
		);
		assert.equal(queuedRunIds(queued).length, 2);

		const stranger = await inviteToJoin(pupa.app, ana.client, delivery.id, {
			email: "bo@example.com",
			displayName: "Bo",
		});
		const denied = await stranger.client.post(
			paths.reconnectMachine(machine.id),
		);
		assert.equal(denied.status, 404);
		const asked = await ana.client.post(paths.reconnectMachine(machine.id));
		assert.equal(asked.status, 204);
		const hurry = await pupa.app.request(machinePaths.hurry, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				[contractHeader]: contractVersion.machine,
			},
			body: "{}",
		});
		assert.equal(hurry.status, 200);
		assert.deepEqual(await json(hurry), { hurry: true });
		const again = await pupa.app.request(machinePaths.hurry, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				[contractHeader]: contractVersion.machine,
			},
			body: "{}",
		});
		assert.deepEqual(await json(again), { hurry: false });
	});

	test("retry refuses a run that is still going, a revoked machine, and a double post", async (t) => {
		let started = false;
		const { ana, delivery, connect, online, machineAgent, machine } =
			await setUp(t, undefined, { disconnectGraceMs: 30_000 });
		connect(async (request) => {
			started = true;
			await new Promise((resolve) => {
				request.signal.addEventListener("abort", () => resolve(undefined), {
					once: true,
				});
			});
			throw new Error("boom");
		});
		await online(true);
		await machineAgent();
		const reading = readEvents(ana.client, delivery.id, startedRuns(1));
		await say(ana.client, delivery.id, "@claude 还在跑");
		const events = await reading;
		const runId = queuedRunIds(events)[0];
		assert.ok(runId);
		await eventually(async () => started, "the child started");
		const early = await ana.client.post(paths.retryRun(delivery.id, runId));
		assert.equal(early.status, 404);

		const revoked = await ana.client.delete(paths.machine(machine.id));
		assert.equal(revoked.status, 204);
		const after = await readEvents(ana.client, delivery.id, finishedRuns(1));
		const failedId = queuedRunIds(after)[0] ?? runId;
		const refused = await ana.client.post(
			paths.retryRun(delivery.id, failedId),
		);
		assert.equal(refused.status, 409);

		const offline = await setUp(t, undefined, { disconnectGraceMs: 200 });
		offline.connect(async () => {
			throw new Error("boom");
		});
		await offline.online(true);
		await offline.machineAgent();
		await say(offline.ana.client, offline.delivery.id, "@claude 离线");
		const failed = await readEvents(
			offline.ana.client,
			offline.delivery.id,
			finishedRuns(1),
		);
		const id = queuedRunIds(failed)[0];
		assert.ok(id);
		offline.dropConnections();
		await new Promise((resolve) => setTimeout(resolve, 400));
		const notReady = await offline.ana.client.post(
			paths.retryRun(offline.delivery.id, id),
		);
		assert.equal(notReady.status, 409);
		const [first, second] = await Promise.all([
			offline.ana.client.post(paths.retryRun(offline.delivery.id, id)),
			offline.ana.client.post(paths.retryRun(offline.delivery.id, id)),
		]);
		assert.equal(first.status, 409);
		assert.equal(second.status, 409);
	});

	test("retry of a run whose follow-up succeeded does not queue another", async (t) => {
		let calls = 0;
		const { ana, delivery, connect, online, machineAgent } = await setUp(t);
		connect(async () => {
			calls += 1;
			if (calls === 1) throw new Error("boom");
			return { reply: "好了" };
		});
		await online(true);
		await machineAgent();
		await say(ana.client, delivery.id, "@claude 失败");
		const failed = await readEvents(ana.client, delivery.id, finishedRuns(1));
		const runId = queuedRunIds(failed)[0];
		assert.ok(runId);
		const retry = await ana.client.post(paths.retryRun(delivery.id, runId));
		assert.equal(retry.status, 202);
		const done = await readEvents(ana.client, delivery.id, (events) => {
			const ids = queuedRunIds(events);
			return ids.length >= 2 && outcomeOf(events, ids[1])?.kind === "succeeded";
		});
		assert.equal(queuedRunIds(done).length, 2);
		const again = await ana.client.post(paths.retryRun(delivery.id, runId));
		assert.equal(again.status, 202);
		const marker = await say(ana.client, delivery.id, "标记");
		const after = await readEvents(ana.client, delivery.id, hasMessage(marker));
		assert.equal(queuedRunIds(after).length, 2);
	});

	const waitUntil = async (check: () => boolean, what: string, ms: number) => {
		const deadline = Date.now() + ms;
		while (!check()) {
			assert.ok(Date.now() < deadline, `timed out waiting until ${what}`);
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	};

	test("reconnectMachine wakes a machine that is waiting out a long backoff", {
		timeout: 30_000,
	}, async (t) => {
		const lines: string[] = [];
		let opened = 0;
		let block = true;
		const { ana, machine, connect, online, dropConnections } = await setUp(
			t,
			async (request) => {
				if ((await readHeartbeat(request))?.register !== true) return undefined;
				opened += 1;
				if (opened === 1 || !block) return undefined;
				return new Response(null, { status: 503 });
			},
		);
		connect(createScriptedRunner(), {
			graceMs: 1,
			log: createLogger((line) => lines.push(line)),
		});
		await online(true);
		dropConnections();
		await waitUntil(
			() => lines.some((line) => line.includes('"inMs":8000')),
			"the backoff reached 8s",
			20_000,
		);
		const seen = opened;
		const started = Date.now();
		block = false;
		const asked = await ana.client.post(paths.reconnectMachine(machine.id));
		assert.equal(asked.status, 204);
		await waitUntil(() => opened > seen, "the machine reconnected", 8_000);
		assert.ok(Date.now() - started < 5_000);
	});

	test("a hanging hurry request is aborted at two seconds and does not stretch the backoff", {
		timeout: 20_000,
	}, async (t) => {
		const lines: string[] = [];
		const hurryMs: number[] = [];
		let opened = 0;
		const { connect, online, dropConnections } = await setUp(
			t,
			async (request) => {
				const { pathname } = new URL(request.url);
				if (pathname === machinePaths.hurry) {
					const started = Date.now();
					return new Promise((resolve) => {
						const timer = setTimeout(() => {
							hurryMs.push(Date.now() - started);
							resolve(Response.json({ hurry: false }));
						}, 5_000);
						request.signal.addEventListener(
							"abort",
							() => {
								clearTimeout(timer);
								hurryMs.push(Date.now() - started);
								resolve(Response.json({ hurry: false }));
							},
							{ once: true },
						);
					});
				}
				if ((await readHeartbeat(request))?.register !== true) return undefined;
				opened += 1;
				return opened === 1 ? undefined : new Response(null, { status: 503 });
			},
		);
		connect(createScriptedRunner(), {
			graceMs: 1,
			log: createLogger((line) => lines.push(line)),
		});
		await online(true);
		dropConnections();
		await waitUntil(
			() => lines.some((line) => line.includes('"inMs":4000')),
			"the backoff reached 4s",
			12_000,
		);
		const logged = lines.length;
		const started = Date.now();
		await waitUntil(
			() =>
				lines
					.slice(logged)
					.some((line) => line.includes("machine.reconnecting")),
			"the 4s backoff ended",
			12_000,
		);
		const elapsed = Date.now() - started;
		assert.ok(elapsed < 7_000, `backoff took ${elapsed}ms`);
		assert.ok(hurryMs.length > 0);
		assert.ok(Math.max(...hurryMs) < 3_000);
	});
});
