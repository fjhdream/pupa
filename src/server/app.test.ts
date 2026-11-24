import assert from "node:assert/strict";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Hono } from "hono";
import {
	AddAgentResponse,
	ApiError,
	type ApiErrorCode,
	Delivery,
	DeliveryList,
	PostMessageResponse,
	paths,
} from "../shared/api.ts";
import { type RunOutcome, TimelineEvent } from "../shared/events.ts";
import { type DeliveryId, newId, type RunId } from "../shared/ids.ts";
import { createApp } from "./app.ts";
import { createLogger } from "./log.ts";
import { createScriptedRunner, defaultScript } from "./runners/scripted.ts";
import type { AgentRunner } from "./runs.ts";
import { DatabaseInUseError } from "./store.ts";

const tempDirs: string[] = [];
const tempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-test-"));
	tempDirs.push(dir);
	return dir;
};
after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const start = (
	runner: AgentRunner,
	{ dataDir = tempDir(), inMemory = true } = {},
) =>
	createApp({
		dataDir,
		databasePath: inMemory ? ":memory:" : undefined,
		runners: { "claude-code": runner },
		userName: "Ana Lima",
		log: createLogger(() => {}),
	});

const json = async (response: Response): Promise<unknown> => response.json();

const post = (app: Hono, path: string, body: unknown) =>
	app.request(path, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});

const createDelivery = async (app: Hono, title = "Ship the beta") => {
	const response = await post(app, paths.deliveries, { title });
	assert.equal(response.status, 201);
	return Delivery.parse(await json(response));
};

const addAgent = async (app: Hono, deliveryId: DeliveryId, handle: string) => {
	const response = await post(app, paths.members(deliveryId), {
		handle,
		displayName: handle,
		agent: { runner: "claude-code", model: "claude-haiku-5-5" },
	});
	assert.equal(response.status, 201);
	return AddAgentResponse.parse(await json(response)).memberId;
};

const say = async (app: Hono, delivery: Delivery, body: string) => {
	const response = await post(app, paths.messages(delivery.id), {
		authorId: delivery.ownerId,
		body,
	});
	assert.equal(response.status, 201);
	return PostMessageResponse.parse(await json(response)).messageId;
};

const cancel = async (app: Hono, deliveryId: DeliveryId, runId: RunId) => {
	const response = await post(app, paths.cancelRun(deliveryId, runId), {});
	assert.equal(response.status, 202);
};

const openEvents = async (
	app: Hono,
	deliveryId: DeliveryId,
	{ after, lastEventId }: { after?: number; lastEventId?: number } = {},
) => {
	const query = after === undefined ? "" : `?after=${after}`;
	const headers: Record<string, string> =
		lastEventId === undefined ? {} : { "last-event-id": String(lastEventId) };
	const response = await app.request(`${paths.events(deliveryId)}${query}`, {
		headers,
	});
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("content-type"), "text/event-stream");
	return response;
};

const collect = async (
	response: Response,
	until: (events: TimelineEvent[]) => boolean,
) => {
	assert.ok(response.body);
	const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
	const events: TimelineEvent[] = [];
	let buffer = "";
	try {
		while (!until(events)) {
			const chunk = await reader.read();
			assert.equal(chunk.done, false, "the event stream ended early");
			const frames = `${buffer}${chunk.value}`.split("\n\n");
			buffer = frames.pop() ?? "";
			for (const frame of frames) {
				const lines = frame.split("\n");
				const data = lines.find((line) => line.startsWith("data: "));
				if (data === undefined) continue;
				const event = TimelineEvent.parse(JSON.parse(data.slice(6)));
				assert.ok(lines.includes(`id: ${event.seq}`));
				events.push(event);
			}
		}
	} finally {
		await reader.cancel();
	}
	return events;
};

const readEvents = async (
	app: Hono,
	deliveryId: DeliveryId,
	until: (events: TimelineEvent[]) => boolean,
	cursor: { after?: number; lastEventId?: number } = {},
) => collect(await openEvents(app, deliveryId, cursor), until);

const finishedRuns = (count: number) => (events: TimelineEvent[]) =>
	events.filter((event) => event.kind === "run.finished").length >= count;

const startedRuns = (count: number) => (events: TimelineEvent[]) =>
	events.filter((event) => event.kind === "run.started").length >= count;

const queuedRunIds = (events: TimelineEvent[]) =>
	events.flatMap((event) =>
		event.kind === "run.queued" ? [event.run.id] : [],
	);

const seqOf = (
	events: TimelineEvent[],
	kind: "run.started" | "run.finished",
	runId: RunId | undefined,
) =>
	events.find((event) => event.kind === kind && event.runId === runId)?.seq ??
	Number.POSITIVE_INFINITY;

const outcomeOf = (
	events: TimelineEvent[],
	runId: RunId | undefined,
): RunOutcome | undefined => {
	const finished = events.find(
		(event) => event.kind === "run.finished" && event.runId === runId,
	);
	return finished?.kind === "run.finished" ? finished.outcome : undefined;
};

const waitForAbort: AgentRunner = ({ signal }, emit) =>
	new Promise((_resolve, reject) => {
		emit({ kind: "note", text: "Working." });
		signal.addEventListener("abort", () => reject(signal.reason), {
			once: true,
		});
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

test("a mention runs the agent and posts its reply in the room's stream", async (t) => {
	const pupa = start(createScriptedRunner());
	t.after(() => pupa.close());
	const delivery = await createDelivery(pupa.app);
	const agentId = await addAgent(pupa.app, delivery.id, "claude");

	const messageId = await say(pupa.app, delivery, "@claude check the build");
	const events = await readEvents(pupa.app, delivery.id, finishedRuns(1));

	assert.deepEqual(
		events.map((event) => [event.seq, event.kind]),
		[
			[1, "member.joined"],
			[2, "member.joined"],
			[3, "message.posted"],
			[4, "run.queued"],
			[5, "run.started"],
			[6, "run.progress"],
			[7, "run.progress"],
			[8, "run.progress"],
			[9, "message.posted"],
			[10, "run.finished"],
		],
	);
	const [owner, agent, request, queued, started, ...rest] = events;
	const reply = rest.at(-2);
	const finished = rest.at(-1);
	assert.ok(owner?.kind === "member.joined");
	assert.deepEqual(owner.member, {
		id: delivery.ownerId,
		kind: "human",
		handle: "ana-lima",
		displayName: "Ana Lima",
	});
	assert.ok(agent?.kind === "member.joined");
	assert.equal(agent.member.id, agentId);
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
	});
	assert.ok(started?.kind === "run.started");
	assert.equal(started.runId, queued.run.id);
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

test("a runner that throws ends the run as failed", async (t) => {
	const pupa = start(async () => {
		throw new Error("The build server is down.");
	});
	t.after(() => pupa.close());
	const delivery = await createDelivery(pupa.app);
	await addAgent(pupa.app, delivery.id, "claude");

	await say(pupa.app, delivery, "@claude deploy");
	const events = await readEvents(pupa.app, delivery.id, finishedRuns(1));

	assert.deepEqual(outcomeOf(events, queuedRunIds(events)[0]), {
		kind: "failed",
		error: "The build server is down.",
	});
	assert.equal(
		events.filter((event) => event.kind === "message.posted").length,
		1,
	);
});

test("a cancel while running ends the run as cancelled", async (t) => {
	const pupa = start(waitForAbort);
	t.after(() => pupa.close());
	const delivery = await createDelivery(pupa.app);
	await addAgent(pupa.app, delivery.id, "claude");
	await say(pupa.app, delivery, "@claude refactor everything");
	const working = await readEvents(pupa.app, delivery.id, (events) =>
		events.some((event) => event.kind === "run.progress"),
	);
	const [runId] = queuedRunIds(working);
	assert.ok(runId);

	await cancel(pupa.app, delivery.id, runId);
	await cancel(pupa.app, delivery.id, runId);
	await readEvents(pupa.app, delivery.id, finishedRuns(1));
	await cancel(pupa.app, delivery.id, runId);
	await cancel(pupa.app, delivery.id, newId.run());
	const marker = await say(pupa.app, delivery, "thanks anyway");
	const events = await readEvents(pupa.app, delivery.id, (seen) =>
		seen.some(
			(event) => event.kind === "message.posted" && event.message.id === marker,
		),
	);

	assert.ok(seqOf(events, "run.started", runId) < Number.POSITIVE_INFINITY);
	assert.deepEqual(outcomeOf(events, runId), { kind: "cancelled" });
	assert.equal(seqOf(events, "run.finished", runId), events.length - 1);
	assert.equal(
		events.filter((event) => event.kind === "run.finished").length,
		1,
	);
});

const ignoresAbort: AgentRunner = (_request, emit) =>
	new Promise(() => {
		emit({ kind: "note", text: "Working." });
	});

test("a cancel ends the run and frees the queue when the runner ignores the abort", {
	timeout: 5000,
}, async (t) => {
	const pupa = start(ignoresAbort);
	t.after(() => pupa.close());
	const delivery = await createDelivery(pupa.app);
	await addAgent(pupa.app, delivery.id, "claude");
	await say(pupa.app, delivery, "@claude first");
	await say(pupa.app, delivery, "@claude second");
	const working = await readEvents(pupa.app, delivery.id, (events) =>
		events.some((event) => event.kind === "run.progress"),
	);
	const [first, second] = queuedRunIds(working);
	assert.ok(first);

	await cancel(pupa.app, delivery.id, first);
	const events = await readEvents(pupa.app, delivery.id, startedRuns(2));

	assert.deepEqual(outcomeOf(events, first), { kind: "cancelled" });
	assert.ok(
		seqOf(events, "run.finished", first) < seqOf(events, "run.started", second),
	);
});

test("a cancel while queued ends the run unstarted and keeps the queue order", async (t) => {
	const gated = gatedRunner();
	const pupa = start(gated.runner);
	t.after(() => pupa.close());
	const delivery = await createDelivery(pupa.app);
	await addAgent(pupa.app, delivery.id, "claude");
	await say(pupa.app, delivery, "@claude first");
	await say(pupa.app, delivery, "@claude second");
	await say(pupa.app, delivery, "@claude third");
	const busy = await readEvents(
		pupa.app,
		delivery.id,
		(events) => startedRuns(1)(events) && queuedRunIds(events).length === 3,
	);
	const [first, second, third] = queuedRunIds(busy);
	assert.ok(second);

	await cancel(pupa.app, delivery.id, second);
	await setImmediate();
	const marker = await say(pupa.app, delivery, "waiting on the first run");
	const waiting = await readEvents(pupa.app, delivery.id, (events) =>
		events.some(
			(event) => event.kind === "message.posted" && event.message.id === marker,
		),
	);

	assert.deepEqual(outcomeOf(waiting, second), { kind: "cancelled" });
	assert.equal(outcomeOf(waiting, first), undefined);
	assert.equal(seqOf(waiting, "run.started", third), Number.POSITIVE_INFINITY);
	gated.releaseAll();
	await readEvents(pupa.app, delivery.id, startedRuns(2));
	gated.releaseAll();
	const done = await readEvents(pupa.app, delivery.id, finishedRuns(3));
	assert.equal(outcomeOf(done, first)?.kind, "succeeded");
	assert.equal(outcomeOf(done, third)?.kind, "succeeded");
	assert.equal(seqOf(done, "run.started", second), Number.POSITIVE_INFINITY);
	assert.ok(
		seqOf(done, "run.finished", first) < seqOf(done, "run.started", third),
	);
});

test("two mentions of one agent run one after the other", async (t) => {
	const pupa = start(createScriptedRunner({ stepDelayMs: 5 }));
	t.after(() => pupa.close());
	const delivery = await createDelivery(pupa.app);
	await addAgent(pupa.app, delivery.id, "claude");

	await say(pupa.app, delivery, "@claude first");
	await say(pupa.app, delivery, "@claude second");
	const events = await readEvents(pupa.app, delivery.id, finishedRuns(2));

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
	const pupa = start(gated.runner);
	t.after(() => pupa.close());
	const delivery = await createDelivery(pupa.app);
	await addAgent(pupa.app, delivery.id, "claude");
	await addAgent(pupa.app, delivery.id, "codex");

	await say(pupa.app, delivery, "@claude and @codex, split the work");
	const busy = await readEvents(pupa.app, delivery.id, startedRuns(2));
	gated.releaseAll();
	const events = await readEvents(pupa.app, delivery.id, finishedRuns(2));

	assert.equal(busy.filter((event) => event.kind === "run.finished").length, 0);
	for (const runId of queuedRunIds(events)) {
		assert.equal(outcomeOf(events, runId)?.kind, "succeeded");
	}
});

test("a second server on a data dir in use refuses to start and changes nothing", async (t) => {
	const dataDir = tempDir();
	const first = start(waitForAbort, { dataDir, inMemory: false });
	t.after(() => first.close());
	const delivery = await createDelivery(first.app);
	await addAgent(first.app, delivery.id, "claude");
	await say(first.app, delivery, "@claude long job");
	const before = await readEvents(first.app, delivery.id, (events) =>
		events.some((event) => event.kind === "run.progress"),
	);

	assert.throws(
		() => start(createScriptedRunner(), { dataDir, inMemory: false }),
		DatabaseInUseError,
	);

	const marker = await say(first.app, delivery, "still running");
	const after = await readEvents(first.app, delivery.id, (seen) =>
		seen.some(
			(event) => event.kind === "message.posted" && event.message.id === marker,
		),
	);
	assert.deepEqual(
		after.map((event) => event.kind),
		[...before.map((event) => event.kind), "message.posted"],
	);
});

test("opening the data a crash left behind fails unfinished runs exactly once", async (t) => {
	const crashedDir = tempDir();
	const crashed = start(waitForAbort, { dataDir: crashedDir, inMemory: false });
	t.after(() => crashed.close());
	const delivery = await createDelivery(crashed.app);
	await addAgent(crashed.app, delivery.id, "claude");
	await say(crashed.app, delivery, "@claude long job");
	await readEvents(crashed.app, delivery.id, startedRuns(1));
	const dataDir = tempDir();
	cpSync(crashedDir, dataDir, { recursive: true });

	const restarted = start(createScriptedRunner(), { dataDir, inMemory: false });
	const events = await readEvents(restarted.app, delivery.id, finishedRuns(1));
	await restarted.close();
	const again = start(createScriptedRunner(), { dataDir, inMemory: false });
	const marker = await say(again.app, delivery, "still here");
	const replay = await readEvents(again.app, delivery.id, (seen) =>
		seen.some(
			(event) => event.kind === "message.posted" && event.message.id === marker,
		),
	);
	await again.close();

	const outcome = outcomeOf(events, queuedRunIds(events)[0]);
	assert.equal(outcome?.kind, "failed");
	assert.deepEqual(
		replay.map((event) => event.kind),
		[...events.map((event) => event.kind), "message.posted"],
	);
});

test("the event stream resumes from a cursor without gaps or duplicates", async (t) => {
	const pupa = start(createScriptedRunner());
	t.after(() => pupa.close());
	const delivery = await createDelivery(pupa.app);
	await addAgent(pupa.app, delivery.id, "claude");
	await say(pupa.app, delivery, "@claude one");
	const all = await readEvents(pupa.app, delivery.id, finishedRuns(1));
	const last = all.length;
	const range = (from: number, to: number) =>
		Array.from({ length: to - from + 1 }, (_, index) => from + index);
	const seqsUntil = async (
		cursor: { after?: number; lastEventId?: number },
		end: number,
	) =>
		(
			await readEvents(
				pupa.app,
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

	const live = await openEvents(pupa.app, delivery.id, { after: 3 });
	await say(pupa.app, delivery, "@claude two");
	await say(pupa.app, delivery, "@claude three");
	const resumed = await collect(live, finishedRuns(3));
	assert.deepEqual(
		resumed.map((event) => event.seq),
		range(4, resumed.length + 3),
	);
});

test("lists deliveries newest first", async (t) => {
	const pupa = start(createScriptedRunner());
	t.after(() => pupa.close());
	const older = await createDelivery(pupa.app, "Older");
	const newer = await createDelivery(pupa.app, "Newer");

	const response = await pupa.app.request(paths.deliveries);

	assert.deepEqual(DeliveryList.parse(await json(response)).deliveries, [
		newer,
		older,
	]);
});

test("a delivery's workspace is the directory its path really points at", async (t) => {
	const pupa = start(createScriptedRunner());
	t.after(() => pupa.close());
	const root = tempDir();
	mkdirSync(join(root, "repo", "nested"), { recursive: true });
	mkdirSync(join(root, "repo", "project"));
	symlinkSync(join(root, "repo", "nested"), join(root, "link"));

	const response = await post(pupa.app, paths.deliveries, {
		title: "Through a link",
		workspaceDir: `${root}/link/../project`,
	});

	assert.equal(response.status, 201);
	assert.equal(
		Delivery.parse(await json(response)).workspaceDir,
		realpathSync(join(root, "repo", "project")),
	);
});

const expectError = async (
	response: Response,
	status: number,
	code: ApiErrorCode,
) => {
	assert.equal(response.status, status);
	assert.equal(ApiError.parse(await json(response)).error.code, code);
};

test("rejects requests that break the API contract", async (t) => {
	const pupa = start(createScriptedRunner());
	t.after(() => pupa.close());
	const delivery = await createDelivery(pupa.app);
	const agentId = await addAgent(pupa.app, delivery.id, "claude");
	const file = join(tempDir(), "file.txt");
	writeFileSync(file, "");

	await expectError(
		await post(pupa.app, paths.deliveries, { title: "" }),
		400,
		"invalid_request",
	);
	for (const workspaceDir of ["relative/dir", file, join(file, "missing")]) {
		await expectError(
			await post(pupa.app, paths.deliveries, { title: "x", workspaceDir }),
			400,
			"workspace_not_a_directory",
		);
	}
	await expectError(
		await pupa.app.request(paths.events(newId.delivery())),
		404,
		"not_found",
	);
	await expectError(
		await post(pupa.app, paths.members(delivery.id), {
			handle: "Claude",
			displayName: "Another Claude",
			agent: { runner: "claude-code", model: "claude-opus-5-5" },
		}),
		409,
		"handle_taken",
	);
	await expectError(
		await post(pupa.app, paths.messages(delivery.id), {
			authorId: agentId,
			body: "I am a human, honest",
		}),
		403,
		"author_not_human_member",
	);
	await expectError(
		await post(pupa.app, paths.messages(delivery.id), {
			authorId: newId.member(),
			body: "hello",
		}),
		403,
		"author_not_human_member",
	);
});

test("the boundary guard rejects a foreign origin and a non-JSON write", async (t) => {
	const pupa = start(createScriptedRunner());
	t.after(() => pupa.close());

	await expectError(
		await pupa.app.request(paths.deliveries, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: "https://evil.example",
			},
			body: JSON.stringify({ title: "Pwned" }),
		}),
		403,
		"forbidden_origin",
	);
	await expectError(
		await pupa.app.request(`http://evil.example${paths.deliveries}`),
		403,
		"forbidden_origin",
	);
	await expectError(
		await pupa.app.request(paths.deliveries, {
			method: "POST",
			headers: { "content-type": "text/plain" },
			body: JSON.stringify({ title: "Simple request" }),
		}),
		400,
		"invalid_request",
	);
	const list = await pupa.app.request(paths.deliveries);
	assert.deepEqual(DeliveryList.parse(await json(list)).deliveries, []);
});
