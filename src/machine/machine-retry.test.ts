import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "../../packages/contract/src/ids.ts";
import { machinePaths } from "../../packages/contract/src/machine-api.ts";
import {
	contractHeader,
	contractVersion,
} from "../../packages/contract/src/version.ts";
import { paths } from "../../packages/contract/src/web-api.ts";
import { createLogger } from "../runtime/log.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import {
	eventually,
	finishedRuns,
	hasMessage,
	inviteToJoin,
	json,
	outcomeOf,
	queuedRunIds,
	readEvents,
	say,
	startedRuns,
} from "../server/testing.ts";
import { readHeartbeat, setUp, waitUntil } from "./machine-test-helpers.ts";

test("retry queues a failed run once, and only its owner can ask the machine to hurry", async (t) => {
	let calls = 0;
	const lines: string[] = [];
	let firstRoot = "";
	const { pupa, ana, delivery, connect, online, machineAgent, token, machine } =
		await setUp(t);
	connect(
		async (request) => {
			calls += 1;
			if (calls > 1) {
				await new Promise((resolve) => {
					request.signal.addEventListener("abort", () => resolve(undefined), {
						once: true,
					});
				});
			}
			firstRoot = request.workspace.rootPath;
			throw new Error(`boom at ${request.workspace.rootPath}`);
		},
		{ log: createLogger((line) => lines.push(line)) },
	);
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
	const finishedLine = lines
		.map((line) => JSON.parse(line) as Record<string, unknown>)
		.find(
			(entry) =>
				entry.event === "machine.job_finished" && entry.runId === runId,
		);
	assert.ok(finishedLine);
	assert.equal(finishedLine.result, "failed");
	assert.equal(finishedLine.reason, "agent");
	assert.equal(typeof finishedLine.detail, "string");
	const detail = finishedLine.detail as string;
	assert.match(detail, /boom/);
	assert.notEqual(firstRoot, "");
	assert.equal(detail.includes(firstRoot), false);
	const [first, second] = await Promise.all([
		ana.client.post(paths.retryRun(delivery.id, runId)),
		ana.client.post(paths.retryRun(delivery.id, runId)),
	]);
	assert.equal(first.status, 202);
	assert.equal(second.status, 202);
	const marker = await say(ana.client, delivery.id, "标记");
	const queued = await readEvents(ana.client, delivery.id, hasMessage(marker));
	assert.equal(queuedRunIds(queued).length, 2);

	const stranger = await inviteToJoin(pupa.app, ana.client, delivery.id, {
		email: "bo@example.com",
		displayName: "Bo",
	});
	const denied = await stranger.client.post(paths.reconnectMachine(machine.id));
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
	const { ana, delivery, connect, online, machineAgent, machine } = await setUp(
		t,
		undefined,
		{ disconnectGraceMs: 30_000 },
	);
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
	const refused = await ana.client.post(paths.retryRun(delivery.id, failedId));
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
