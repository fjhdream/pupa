import assert from "node:assert/strict";
import { test } from "node:test";
import type {
	RunStep,
	TimelineEvent,
} from "../../packages/contract/src/events.ts";
import type { AgentRunner } from "../runtime/runner.ts";
import {
	cloneDatabase,
	holdEvents,
	storedEventsWith,
} from "../server/test-postgres.ts";
import {
	clientFor,
	eventually,
	finishedRuns,
	listen,
	outcomeOf,
	queuedRunIds,
	readEvents,
	say,
	startedRuns,
	startPupa,
} from "../server/testing.ts";
import { refuseOnServer, setUp } from "./machine-test-helpers.ts";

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
