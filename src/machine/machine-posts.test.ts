import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { Hono } from "hono";
import type {
	RunStep,
	TimelineEvent,
} from "../../packages/contract/src/events.ts";
import type { DeliveryId } from "../../packages/contract/src/ids.ts";
import { imageNameHeader } from "../../packages/contract/src/images.ts";
import {
	MachineResultRequest,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import { versionHeaders } from "../../packages/contract/src/version.ts";
import { paths, UploadedImage } from "../../packages/contract/src/web-api.ts";
import { createOrigin } from "../runtime/git-test-helpers.ts";
import { createLogger } from "../runtime/log.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import {
	cancel,
	eventually,
	finishedRuns,
	json,
	listen,
	outcomeOf,
	queuedRunIds,
	readEvents,
	say,
	startedRuns,
} from "../server/testing.ts";
import { readHeartbeat, setUp } from "./machine-test-helpers.ts";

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

test("a reply names the commits the run left unpushed, also when the reply is cut", async (t) => {
	const results: MachineResultRequest[] = [];
	const { ana, delivery, connect, online, machineAgent } = await setUp(
		t,
		async (request) => {
			if (resultPath.test(new URL(request.url).pathname)) {
				results.push(MachineResultRequest.parse(await request.clone().json()));
			}
			return undefined;
		},
	);
	connect(async ({ workspace }) => {
		createOrigin(join(workspace.rootPath, "work", "app"));
		return { reply: "x".repeat(200_000) };
	});
	await online(true);
	await machineAgent();

	await say(ana.client, delivery.id, "@claude change the code");
	await readEvents(ana.client, delivery.id, finishedRuns(1));

	assert.partialDeepStrictEqual(results, [
		{
			kind: "replied",
			unpushed: [{ path: "work/app", branch: "main", commits: 1 }],
		},
	]);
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
			failure: { reason: "machine-disconnected", machineName: "Ana's laptop" },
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
		{ disconnectGraceMs: 200 },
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

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

async function sayWithImage(
	{ ana, server }: Awaited<ReturnType<typeof setUp>>,
	deliveryId: DeliveryId,
	body: string,
) {
	const uploaded = await fetch(
		new URL(paths.uploadImage(deliveryId), server.url),
		{
			method: "POST",
			headers: {
				...versionHeaders("web"),
				cookie: ana.client.cookie ?? "",
				"content-type": "image/png",
				[imageNameHeader]: "dot.png",
			},
			body: png,
		},
	);
	const { image } = UploadedImage.parse(await json(uploaded));
	const posted = await ana.client.post(paths.messages(deliveryId), {
		body,
		images: [image.id],
	});
	assert.equal(posted.status, 201);
}

function isImageDownload(request: Request) {
	const { pathname } = new URL(request.url);
	return (
		request.method === "GET" &&
		/^\/api\/machine\/jobs\/[^/]+\/images\//.test(pathname)
	);
}

test("a run whose attachments cannot be written fails, and the program goes on", {
	timeout: 20_000,
}, async (t) => {
	const { TMPDIR } = process.env;
	function restoreTempDir() {
		delete process.env.TMPDIR;
		if (TMPDIR !== undefined) process.env.TMPDIR = TMPDIR;
	}
	t.after(restoreTempDir);
	const setup = await setUp(t, (request) => {
		if (isImageDownload(request)) process.env.TMPDIR = "/nowhere/at/all";
		return undefined;
	});
	const { ana, delivery, connect, online, machineAgent } = setup;
	connect(createScriptedRunner({ reply: "Still here." }));
	await online(true);
	await machineAgent();

	await sayWithImage(setup, delivery.id, "@claude look");
	const failed = await readEvents(ana.client, delivery.id, finishedRuns(1));
	restoreTempDir();
	const outcome = outcomeOf(failed, queuedRunIds(failed)[0]);
	assert.ok(outcome?.kind === "failed" && outcome.failure.reason === "agent");
	assert.match(outcome.failure.detail, /ENOENT/);

	await say(ana.client, delivery.id, "@claude still there?");
	const events = await readEvents(ana.client, delivery.id, finishedRuns(2));
	assert.equal(outcomeOf(events, queuedRunIds(events)[1])?.kind, "succeeded");
});

test("a run cancelled while its attachment downloads posts no result", {
	timeout: 20_000,
}, async (t) => {
	let results = 0;
	let downloading = false;
	let gaveUp = false;
	const setup = await setUp(t, (request) => {
		if (resultPath.test(new URL(request.url).pathname)) results += 1;
		// The next run downloads the same image, and gets it.
		if (downloading || !isImageDownload(request)) return undefined;
		downloading = true;
		return new Promise((resolve) => {
			request.signal.addEventListener("abort", () => {
				gaveUp = true;
				resolve(new Response(null, { status: 503 }));
			});
		});
	});
	const { ana, delivery, connect, online, machineAgent } = setup;
	connect(createScriptedRunner({ reply: "The next run." }));
	await online(true);
	await machineAgent();
	const reading = readEvents(ana.client, delivery.id, startedRuns(1));
	await sayWithImage(setup, delivery.id, "@claude look");
	const [runId] = queuedRunIds(await reading);
	assert.ok(runId);
	await eventually(() => downloading, "the attachment is on its way");

	await cancel(ana.client, delivery.id, runId);
	await eventually(() => gaveUp, "the machine stops the download");
	await say(ana.client, delivery.id, "@claude go on");
	const events = await readEvents(ana.client, delivery.id, finishedRuns(2));

	assert.deepEqual(outcomeOf(events, runId), { kind: "cancelled" });
	assert.equal(outcomeOf(events, queuedRunIds(events)[1])?.kind, "succeeded");
	assert.equal(results, 1);
});

function progressOf(events: readonly TimelineEvent[]) {
	return events.flatMap((event) =>
		event.kind === "run.progress" ? [event.step] : [],
	);
}

test("a reply finished during an outage longer than the local grace arrives with its last step", {
	timeout: 20_000,
}, async (t) => {
	const finish = Promise.withResolvers<void>();
	let down = false;
	const { ana, delivery, connect, online, machineAgent, dropConnections } =
		await setUp(t, () =>
			down ? new Response(null, { status: 503 }) : undefined,
		);
	const lines: string[] = [];
	const first: RunStep = { kind: "note", text: "Halfway." };
	const last: RunStep = { kind: "note", text: "Said while offline." };
	connect(
		async (_request, emit) => {
			emit(first);
			await finish.promise;
			emit(last);
			return { reply: "Finished while offline." };
		},
		{ graceMs: 400, log: createLogger((line) => lines.push(line)) },
	);
	await online(true);
	await machineAgent();
	const reading = readEvents(
		ana.client,
		delivery.id,
		(events) => progressOf(events).length > 0,
	);
	await say(ana.client, delivery.id, "@claude try");
	await reading;

	down = true;
	dropConnections();
	finish.resolve();
	await eventually(
		() => lines.some((line) => line.includes("machine.grace_elapsed")),
		"the local grace ends",
	);
	down = false;
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

	assert.equal(outcomeOf(events, queuedRunIds(events)[0])?.kind, "succeeded");
	assert.deepEqual(progressOf(events), [first, last]);
});

test("a step the server keeps failing on does not hold back the result", {
	timeout: 20_000,
}, async (t) => {
	const flaky = failing(/\/steps$/, Number.POSITIVE_INFINITY);
	const { ana, delivery, connect, online, machineAgent } = await setUp(
		t,
		flaky.intercept,
	);
	connect(
		createScriptedRunner({
			steps: [{ kind: "note", text: "Never recorded." }],
			reply: "Here is the answer.",
		}),
		{ graceMs: 400 },
	);
	await online(true);
	await machineAgent();

	await say(ana.client, delivery.id, "@claude try");
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

	assert.equal(outcomeOf(events, queuedRunIds(events)[0])?.kind, "succeeded");
	assert.deepEqual(progressOf(events), []);
});

test("a step post that loses its connection keeps the session", {
	timeout: 20_000,
}, async (t) => {
	let lost = 0;
	const { ana, delivery, connect, online, machineAgent } = await setUp(
		t,
		(request, _app, env) => {
			if (lost > 0 || !new URL(request.url).pathname.endsWith("/steps")) {
				return undefined;
			}
			lost += 1;
			env.incoming.socket?.destroy();
			return new Response(null, { status: 503 });
		},
	);
	const steps: RunStep[] = [{ kind: "note", text: "Sent twice." }];
	const lines: string[] = [];
	connect(createScriptedRunner({ steps, reply: "Done." }), {
		log: createLogger((line) => lines.push(line)),
	});
	await online(true);
	await machineAgent();

	await say(ana.client, delivery.id, "@claude try");
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

	assert.equal(outcomeOf(events, queuedRunIds(events)[0])?.kind, "succeeded");
	assert.deepEqual(progressOf(events), steps);
	assert.equal(lost, 1);
	assert.deepEqual(
		lines.filter((line) => line.includes("machine.disconnected")),
		[],
	);
});
