import assert from "node:assert/strict";
import {
	mkdirSync,
	realpathSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { newId } from "../../packages/contract/src/ids.ts";
import {
	Delivery,
	DeliveryList,
	paths,
} from "../../packages/contract/src/web-api.ts";
import type { AgentRunner } from "../runtime/runner.ts";
import { RunnerFailedError } from "../runtime/runner-failure.ts";
import {
	createScriptedRunner,
	defaultScript,
} from "../runtime/runners/scripted.ts";
import { newToken } from "./auth.ts";
import { DatabaseInUseError } from "./store.ts";
import { cloneDatabase, createTestDatabase } from "./test-postgres.ts";
import {
	addAgent,
	cancel,
	clientFor,
	collect,
	createDelivery,
	expectError,
	finishedRuns,
	hasMessage,
	json,
	openEvents,
	outcomeOf,
	queuedRunIds,
	readEvents,
	say,
	seqOf,
	setUpAdmin,
	startedRuns,
	startPupa,
	tempDir,
} from "./testing.ts";

const waitForAbort: AgentRunner = ({ signal }, emit) =>
	new Promise((_resolve, reject) => {
		emit({ kind: "note", text: "Working." });
		signal.addEventListener("abort", () => reject(signal.reason), {
			once: true,
		});
	});

const ignoresAbort: AgentRunner = (_request, emit) =>
	new Promise(() => {
		emit({ kind: "note", text: "Working." });
	});

const gatedRunner = () => {
	const releases: Array<() => void> = [];
	const runner: AgentRunner = ({ signal }) =>
		new Promise((resolve, reject) => {
			signal.addEventListener("abort", () => reject(signal.reason), {
				once: true,
			});
			releases.push(() => resolve({ reply: "Released." }));
		});
	return {
		runner,
		releaseAll: () => {
			for (const release of releases.splice(0)) release();
		},
	};
};

const started = async (runner?: AgentRunner) => {
	const pupa = await startPupa({ runner });
	const admin = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(admin.client);
	return { pupa, admin, client: admin.client, delivery };
};

test("a mention runs the agent and posts its reply in the room's stream", async (t) => {
	const { pupa, admin, client, delivery } = await started();
	t.after(() => pupa.close());
	const agentId = await addAgent(client, delivery.id, "claude");

	const messageId = await say(client, delivery.id, "@claude check the build");
	const events = await readEvents(client, delivery.id, finishedRuns(1));

	assert.deepEqual(
		events.map((event) => [event.seq, event.kind]),
		[
			[1, "member.joined"],
			[2, "context.patched"],
			[3, "member.joined"],
			[4, "message.posted"],
			[5, "run.queued"],
			[6, "run.started"],
			[7, "run.progress"],
			[8, "run.progress"],
			[9, "run.progress"],
			[10, "message.posted"],
			[11, "run.finished"],
		],
	);
	const [owner, opened, agent, request, queued, runStarted, ...rest] = events;
	assert.ok(opened?.kind === "context.patched");
	assert.deepEqual(opened.patches, [
		{ op: "set", field: "focus", value: "Ship the beta" },
	]);
	const reply = rest.at(-2);
	const finished = rest.at(-1);
	assert.ok(owner?.kind === "member.joined");
	assert.deepEqual(owner.member, {
		id: delivery.ownerId,
		kind: "human",
		handle: "ana-lima",
		displayName: "Ana Lima",
		userId: admin.user.id,
		role: "owner",
	});
	assert.ok(agent?.kind === "member.joined");
	assert.deepEqual(agent.member, {
		id: agentId,
		kind: "agent",
		handle: "claude",
		displayName: "claude",
		agent: {
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
			permissions: {
				permissionMode: "auto",
				permissionPrompts: "none",
				allowRead: [],
				allowDomains: [],
				allowEnv: [],
			},
			thinking: {
				runner: "claude-code",
				effort: "medium",
				ultracode: false,
			},
		},
	});
	assert.ok(request?.kind === "message.posted");
	assert.deepEqual(request.message, {
		id: messageId,
		authorId: delivery.ownerId,
		body: "@claude check the build",
		mentions: [agentId],
	});
	assert.ok(queued?.kind === "run.queued");
	assert.deepEqual(queued.run, {
		id: queued.run.id,
		agentId,
		triggerMessageId: messageId,
		thinking: {
			runner: "claude-code",
			effort: "medium",
			ultracode: false,
		},
	});
	assert.ok(runStarted?.kind === "run.started");
	assert.equal(runStarted.runId, queued.run.id);
	assert.deepEqual(
		rest
			.slice(0, 3)
			.map((event) => (event.kind === "run.progress" ? event.step : undefined)),
		defaultScript.steps,
	);
	assert.ok(reply?.kind === "message.posted");
	assert.equal(reply.message.authorId, agentId);
	assert.equal(reply.message.body, defaultScript.reply);
	assert.ok(finished?.kind === "run.finished");
	assert.equal(finished.runId, queued.run.id);
	assert.deepEqual(finished.outcome, {
		kind: "succeeded",
		replyMessageId: reply.message.id,
	});
});

test("a server agent runs in the delivery's workspace on the agent's model", async (t) => {
	const requests: Array<{ workspaceDir: string; model: string }> = [];
	const { pupa, client, delivery } = await started(
		async ({ workspaceDir, model }) => {
			requests.push({ workspaceDir, model });
			return { reply: "Seen." };
		},
	);
	t.after(() => pupa.close());
	await addAgent(client, delivery.id, "claude");

	await say(client, delivery.id, "@claude where are you?");
	await readEvents(client, delivery.id, finishedRuns(1));

	assert.deepEqual(requests, [
		{ workspaceDir: delivery.workspaceDir, model: "claude-haiku-5-5" },
	]);
});

test("a runner that throws ends the run as failed", async (t) => {
	const { pupa, client, delivery } = await started(async () => {
		throw new Error("The build server is down.");
	});
	t.after(() => pupa.close());
	await addAgent(client, delivery.id, "claude");

	await say(client, delivery.id, "@claude deploy");
	const events = await readEvents(client, delivery.id, finishedRuns(1));

	assert.deepEqual(outcomeOf(events, queuedRunIds(events)[0]), {
		kind: "failed",
		failure: { reason: "agent", detail: "The build server is down." },
	});
	assert.equal(
		events.filter((event) => event.kind === "message.posted").length,
		1,
	);
});

test("an agent that writes no reply ends the run as failed for that reason", async (t) => {
	const { pupa, client, delivery } = await started(async () => ({
		reply: " \n",
	}));
	t.after(() => pupa.close());
	await addAgent(client, delivery.id, "claude");

	await say(client, delivery.id, "@claude anything?");
	const events = await readEvents(client, delivery.id, finishedRuns(1));

	assert.deepEqual(outcomeOf(events, queuedRunIds(events)[0]), {
		kind: "failed",
		failure: { reason: "no-reply" },
	});
	assert.equal(
		events.filter((event) => event.kind === "run.finished").length,
		1,
	);
});

test("a cancel while running ends the run as cancelled", async (t) => {
	const { pupa, client, delivery } = await started(waitForAbort);
	t.after(() => pupa.close());
	await addAgent(client, delivery.id, "claude");
	await say(client, delivery.id, "@claude refactor everything");
	const working = await readEvents(client, delivery.id, (events) =>
		events.some((event) => event.kind === "run.progress"),
	);
	const [runId] = queuedRunIds(working);
	assert.ok(runId);

	await cancel(client, delivery.id, runId);
	await cancel(client, delivery.id, runId);
	await readEvents(client, delivery.id, finishedRuns(1));
	await cancel(client, delivery.id, runId);
	await cancel(client, delivery.id, newId.run());
	const marker = await say(client, delivery.id, "thanks anyway");
	const events = await readEvents(client, delivery.id, hasMessage(marker));

	assert.ok(seqOf(events, "run.started", runId) < Number.POSITIVE_INFINITY);
	assert.deepEqual(outcomeOf(events, runId), { kind: "cancelled" });
	assert.equal(seqOf(events, "run.finished", runId), events.length - 1);
	assert.equal(
		events.filter((event) => event.kind === "run.finished").length,
		1,
	);
});

test("a cancel ends the run and frees the queue when the runner ignores the abort", {
	timeout: 5000,
}, async (t) => {
	const { pupa, client, delivery } = await started(ignoresAbort);
	t.after(() => pupa.close());
	await addAgent(client, delivery.id, "claude");
	await say(client, delivery.id, "@claude first");
	await say(client, delivery.id, "@claude second");
	const working = await readEvents(client, delivery.id, (events) =>
		events.some((event) => event.kind === "run.progress"),
	);
	const [first, second] = queuedRunIds(working);
	assert.ok(first);

	await cancel(client, delivery.id, first);
	const events = await readEvents(client, delivery.id, startedRuns(2));

	assert.deepEqual(outcomeOf(events, first), { kind: "cancelled" });
	assert.ok(
		seqOf(events, "run.finished", first) < seqOf(events, "run.started", second),
	);
});

test("a cancel while queued ends the run unstarted and keeps the queue order", async (t) => {
	const gated = gatedRunner();
	const { pupa, client, delivery } = await started(gated.runner);
	t.after(() => pupa.close());
	await addAgent(client, delivery.id, "claude");
	await say(client, delivery.id, "@claude first");
	await say(client, delivery.id, "@claude second");
	await say(client, delivery.id, "@claude third");
	const busy = await readEvents(
		client,
		delivery.id,
		(events) => startedRuns(1)(events) && queuedRunIds(events).length === 3,
	);
	const [first, second, third] = queuedRunIds(busy);
	assert.ok(second);

	await cancel(client, delivery.id, second);
	await setImmediate();
	const marker = await say(client, delivery.id, "waiting on the first run");
	const waiting = await readEvents(client, delivery.id, hasMessage(marker));

	assert.deepEqual(outcomeOf(waiting, second), { kind: "cancelled" });
	assert.equal(outcomeOf(waiting, first), undefined);
	assert.equal(seqOf(waiting, "run.started", third), Number.POSITIVE_INFINITY);
	gated.releaseAll();
	await readEvents(client, delivery.id, startedRuns(2));
	gated.releaseAll();
	const done = await readEvents(client, delivery.id, finishedRuns(3));
	assert.equal(outcomeOf(done, first)?.kind, "succeeded");
	assert.equal(outcomeOf(done, third)?.kind, "succeeded");
	assert.equal(seqOf(done, "run.started", second), Number.POSITIVE_INFINITY);
	assert.ok(
		seqOf(done, "run.finished", first) < seqOf(done, "run.started", third),
	);
});

test("two mentions of one agent run one after the other", async (t) => {
	const { pupa, client, delivery } = await started(
		createScriptedRunner({ stepDelayMs: 5 }),
	);
	t.after(() => pupa.close());
	await addAgent(client, delivery.id, "claude");

	await say(client, delivery.id, "@claude first");
	await say(client, delivery.id, "@claude second");
	const events = await readEvents(client, delivery.id, finishedRuns(2));

	const [first, second] = queuedRunIds(events);
	assert.ok(
		seqOf(events, "run.finished", first) < seqOf(events, "run.started", second),
	);
	assert.equal(outcomeOf(events, second)?.kind, "succeeded");
});

test("mentions of two agents run at the same time", {
	timeout: 5000,
}, async (t) => {
	const gated = gatedRunner();
	const { pupa, client, delivery } = await started(gated.runner);
	t.after(() => pupa.close());
	await addAgent(client, delivery.id, "claude");
	await addAgent(client, delivery.id, "codex");

	await say(client, delivery.id, "@claude and @codex, split the work");
	const busy = await readEvents(client, delivery.id, startedRuns(2));
	gated.releaseAll();
	const events = await readEvents(client, delivery.id, finishedRuns(2));

	assert.equal(busy.filter((event) => event.kind === "run.finished").length, 0);
	for (const runId of queuedRunIds(events)) {
		assert.equal(outcomeOf(events, runId)?.kind, "succeeded");
	}
});

test("a second shared server starts alongside the first without disturbing active runs, while local SQLite still locks", async (t) => {
	const dataDir = tempDir();
	const databaseUrl = await createTestDatabase();
	const first = await startPupa({
		runner: waitForAbort,
		dataDir,
		databaseUrl,
	});
	t.after(() => first.close());
	const { client } = await setUpAdmin(first.app);
	const delivery = await createDelivery(client);
	await addAgent(client, delivery.id, "claude");
	await say(client, delivery.id, "@claude long job");
	const before = await readEvents(client, delivery.id, (events) =>
		events.some((event) => event.kind === "run.progress"),
	);

	const second = await startPupa({
		runner: waitForAbort,
		dataDir: tempDir(),
		databaseUrl,
	});
	t.after(() => second.close());

	const secondClient = clientFor(second.app, client.cookie);
	const marker = await say(secondClient, delivery.id, "still running");
	const after = await readEvents(client, delivery.id, hasMessage(marker));
	assert.deepEqual(
		after.map((event) => event.kind),
		[...before.map((event) => event.kind), "message.posted"],
	);

	const localRoot = tempDir();
	const localMode = {
		kind: "local" as const,
		person: { displayName: "Ana Lima" },
		entryKey: newToken.entry(),
		computer: {
			bindingDir: join(localRoot, "machine"),
			workspaceDir: join(localRoot, "work"),
			machineName: "laptop",
			connect: async () => "stopped" as const,
		},
	};
	const localFirst = await startPupa({ dataDir: localRoot, mode: localMode });
	t.after(() => localFirst.close());
	await assert.rejects(
		() => startPupa({ dataDir: localRoot, mode: localMode }),
		DatabaseInUseError,
	);
});

test("opening the data a crash left behind fails unfinished runs exactly once", async (t) => {
	const crashedDir = tempDir();
	const crashed = await startPupa({
		runner: waitForAbort,
		dataDir: crashedDir,
	});
	t.after(() => crashed.close());
	const admin = await setUpAdmin(crashed.app);
	const delivery = await createDelivery(admin.client);
	await addAgent(admin.client, delivery.id, "claude");
	await say(admin.client, delivery.id, "@claude long job");
	await readEvents(admin.client, delivery.id, startedRuns(1));
	const databaseUrl = await cloneDatabase(crashed.databaseUrl);

	const restarted = await startPupa({ dataDir: tempDir(), databaseUrl });
	const restartedClient = clientFor(restarted.app, admin.client.cookie);
	const events = await readEvents(
		restartedClient,
		delivery.id,
		finishedRuns(1),
	);
	await restarted.close();
	const again = await startPupa({ dataDir: tempDir(), databaseUrl });
	const againClient = clientFor(again.app, admin.client.cookie);
	const marker = await say(againClient, delivery.id, "still here");
	const replay = await readEvents(againClient, delivery.id, hasMessage(marker));
	await again.close();

	assert.deepEqual(outcomeOf(events, queuedRunIds(events)[0]), {
		kind: "failed",
		failure: { reason: "server-restarted" },
	});
	assert.deepEqual(
		replay.map((event) => event.kind),
		[...events.map((event) => event.kind), "message.posted"],
	);
});

test("the event stream resumes from a cursor without gaps or duplicates", async (t) => {
	const { pupa, client, delivery } = await started();
	t.after(() => pupa.close());
	await addAgent(client, delivery.id, "claude");
	await say(client, delivery.id, "@claude one");
	const all = await readEvents(client, delivery.id, finishedRuns(1));
	const last = all.length;
	const range = (from: number, to: number) =>
		Array.from({ length: to - from + 1 }, (_, index) => from + index);
	const seqsUntil = async (
		cursor: { after?: number; lastEventId?: number },
		end: number,
	) =>
		(
			await readEvents(
				client,
				delivery.id,
				(events) => events.at(-1)?.seq === end,
				cursor,
			)
		).map((event) => event.seq);

	assert.deepEqual(await seqsUntil({ after: 4 }, last), range(5, last));
	assert.deepEqual(await seqsUntil({ lastEventId: 6 }, last), range(7, last));
	assert.deepEqual(
		await seqsUntil({ after: 2, lastEventId: 8 }, last),
		range(9, last),
	);

	const live = await openEvents(client, delivery.id, { after: 3 });
	await say(client, delivery.id, "@claude two");
	await say(client, delivery.id, "@claude three");
	const resumed = await collect(live, finishedRuns(3));
	assert.deepEqual(
		resumed.map((event) => event.seq),
		range(4, resumed.length + 3),
	);
});

test("lists deliveries newest first", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const { client } = await setUpAdmin(pupa.app);
	const older = await createDelivery(client, { title: "Older" });
	const newer = await createDelivery(client, { title: "Newer" });

	const response = await client.get(paths.deliveries);

	assert.deepEqual(DeliveryList.parse(await json(response)).deliveries, [
		newer,
		older,
	]);
});

test("a delivery's workspace is the directory its path really points at", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const { client } = await setUpAdmin(pupa.app);
	const root = tempDir();
	mkdirSync(join(root, "repo", "nested"), { recursive: true });
	mkdirSync(join(root, "repo", "project"));
	symlinkSync(join(root, "repo", "nested"), join(root, "link"));

	const response = await client.post(paths.deliveries, {
		title: "Through a link",
		workspaceDir: `${root}/link/../project`,
	});

	assert.equal(response.status, 201);
	assert.equal(
		Delivery.parse(await json(response)).workspaceDir,
		realpathSync(join(root, "repo", "project")),
	);
});

test("rejects requests that break the API contract", async (t) => {
	const { pupa, client, delivery } = await started();
	t.after(() => pupa.close());
	await addAgent(client, delivery.id, "claude");
	const file = join(tempDir(), "file.txt");
	writeFileSync(file, "");

	await expectError(
		await client.post(paths.deliveries, { title: "" }),
		400,
		"invalid_request",
	);
	for (const workspaceDir of ["relative/dir", file, join(file, "missing")]) {
		await expectError(
			await client.post(paths.deliveries, { title: "x", workspaceDir }),
			400,
			"workspace_not_a_directory",
		);
	}
	await expectError(
		await client.get(paths.events(newId.delivery())),
		404,
		"not_found",
	);
	for (const handle of ["Claude", "ana-lima"]) {
		await expectError(
			await client.post(paths.agents(delivery.id), {
				handle,
				displayName: "Another",
				model: "claude-opus-5-5",
				host: { kind: "server" },
			}),
			409,
			"handle_taken",
		);
	}
	await expectError(
		await client.post(paths.messages(delivery.id), { body: "   " }),
		400,
		"invalid_request",
	);
});

test("the workspace's path leaves the server as . in steps, replies, and failures", async (t) => {
	let workspace = "";
	const { pupa, client, delivery } = await started(
		async ({ workspaceDir }, emit) => {
			workspace = workspaceDir;
			emit({ kind: "note", text: `Looking in \`${workspaceDir}\`.` });
			emit({
				kind: "tool",
				callId: "t-1",
				tool: "Read",
				summary: `${workspaceDir}/package.json`,
			});
			throw new Error(`Cannot write ${workspaceDir}/dist/out.js`);
		},
	);
	t.after(() => pupa.close());
	await addAgent(client, delivery.id, "claude");

	await say(client, delivery.id, "@claude look");
	const events = await readEvents(client, delivery.id, finishedRuns(1));

	assert.ok(workspace.length > 0);
	assert.ok(!JSON.stringify(events).includes(workspace));
	assert.deepEqual(
		events.flatMap((event) =>
			event.kind === "run.progress" ? [event.step] : [],
		),
		[
			{ kind: "note", text: "Looking in `.`." },
			{ kind: "tool", callId: "t-1", tool: "Read", summary: "./package.json" },
		],
	);
	assert.deepEqual(outcomeOf(events, queuedRunIds(events)[0]), {
		kind: "failed",
		failure: { reason: "agent", detail: "Cannot write ./dist/out.js" },
	});
});

test("a reply that names the workspace's path names . instead", async (t) => {
	const { pupa, client, delivery } = await started(
		async ({ workspaceDir }) => ({
			reply: `Wrote ${workspaceDir}/notes.md.`,
		}),
	);
	t.after(() => pupa.close());
	await addAgent(client, delivery.id, "claude");

	await say(client, delivery.id, "@claude write notes");
	const events = await readEvents(client, delivery.id, finishedRuns(1));

	const replies = events.flatMap((event) =>
		event.kind === "message.posted" ? [event.message.body] : [],
	);
	assert.deepEqual(replies, ["@claude write notes", "Wrote ./notes.md."]);
});

test("a server agent whose sandbox cannot start fails the run for that reason", async (t) => {
	const { pupa, client, delivery } = await started(async () => {
		throw new RunnerFailedError({
			reason: "sandbox-unavailable",
			detail: "bubblewrap is missing.",
		});
	});
	t.after(() => pupa.close());
	await addAgent(client, delivery.id, "claude");

	await say(client, delivery.id, "@claude build it");
	const events = await readEvents(client, delivery.id, finishedRuns(1));

	assert.deepEqual(outcomeOf(events, queuedRunIds(events)[0]), {
		kind: "failed",
		failure: {
			reason: "sandbox-unavailable",
			detail: "bubblewrap is missing.",
		},
	});
});

test("a delivery without a named directory gets a fresh git repository to work in", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const admin = await setUpAdmin(pupa.app);

	const delivery = await createDelivery(admin.client);

	assert.ok(delivery.workspaceDir);
	assert.equal(
		statSync(join(delivery.workspaceDir, ".git")).isDirectory(),
		true,
	);
});
