import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
	type MachineId,
	newId,
} from "../../../../packages/contract/src/ids.ts";
import { imageSentences } from "../../../../packages/contract/src/images.ts";
import type { MachineEvent } from "../../../../packages/contract/src/machine-api.ts";
import {
	defaultClaudePermissions,
	defaultCodexPermissions,
} from "../../../../packages/contract/src/permissions.ts";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import { version } from "../../../../packages/contract/src/version.ts";
import { RunnerFailedError } from "../../../runtime/runner-failure.ts";
import {
	createMachineHub,
	MachineDisconnectedError,
	MachineNotReadyError,
	MachineOfflineError,
	MachineRevokedError,
	type RunSink,
} from "./machines.ts";

const jobWorkspace = () => ({
	id: newId.workspace(),
	backing: { kind: "remote-desk" as const },
	syncMode: "auto" as const,
	pullBeforeRun: true,
	pushAfterRun: true,
	remoteRevision: 0,
	artifacts: [],
});

const claudeJob = () => ({
	runId: newId.run(),
	prompt: "hello",
	systemPrompt: "",
	workspace: jobWorkspace(),
	agent: {
		runner: "claude-code" as const,
		model: "claude-haiku-5-5" as const,
		permissions: defaultClaudePermissions,
	},
});

const codexJob = () => ({
	runId: newId.run(),
	prompt: "hello",
	systemPrompt: "",
	workspace: jobWorkspace(),
	agent: {
		runner: "codex" as const,
		model: "gpt-6.2-sol" as const,
		permissions: defaultCodexPermissions,
	},
});

const link = () => {
	const sent: MachineEvent[] = [];
	return {
		sent,
		send: (event: MachineEvent) => {
			sent.push(event);
		},
		close: () => {},
		abort: () => {},
	};
};

const imageJob = () => ({
	...claudeJob(),
	images: [
		{
			id: newId.image(),
			name: "shot.png",
			mediaType: "image/png" as const,
			bytes: 8,
		},
	],
});

const sink = (): RunSink => ({
	record: async () => {},
	ended: Promise.resolve(),
});

const host = (machineId: MachineId) => ({
	kind: "machine" as const,
	machineId,
	machineName: "笔记本",
});

test("a connected machine receives no job until it reports a usable program", async () => {
	const hub = createMachineHub();
	const machineId = newId.machine();
	const machine = link();
	const firstId = newId.machineConnection();
	hub.connect(machineId, firstId, machine);
	const pending = hub.dispatch(
		host(machineId),
		claudeJob(),
		sink(),
		new AbortController().signal,
	);

	await sleep(30);
	assert.equal(machine.sent.length, 0);
	assert.equal(hub.status(machineId).programs["claude-code"].state, "checking");
	assert.equal(hub.reportPrograms(machineId, firstId, readyReport()), true);

	await sleep(20);
	const job = machine.sent.find((event) => event.kind === "job");
	assert.equal(job?.kind, "job");
	if (job?.kind !== "job") return;
	assert.equal(
		await hub.finish(machineId, job.job.runId, {
			kind: "replied",
			reply: "好",
		}),
		true,
	);
	assert.deepEqual(await pending, { reply: "好" });
});

test("an unready program is not sent a job", async () => {
	const hub = createMachineHub();
	const machineId = newId.machine();
	const machine = link();
	const connectionId = newId.machineConnection();
	hub.connect(machineId, connectionId, machine);
	hub.reportPrograms(machineId, connectionId, {
		...readyReport(),
		codex: {
			installed: false,
			loggedIn: false,
			hint: "没有安装 Codex。请先安装 Codex CLI，然后重新连接这台机器。",
		},
	});

	const claude = hub.dispatch(
		host(machineId),
		claudeJob(),
		sink(),
		new AbortController().signal,
	);
	await sleep(20);
	const sent = machine.sent.find((event) => event.kind === "job");
	assert.equal(sent?.kind, "job");
	if (sent?.kind !== "job") return;
	await hub.finish(machineId, sent.job.runId, { kind: "replied", reply: "好" });
	await claude;

	await assert.rejects(
		hub.dispatch(
			host(machineId),
			codexJob(),
			sink(),
			new AbortController().signal,
		),
		(error: unknown) =>
			error instanceof MachineNotReadyError &&
			/没有安装 Codex/.test(error.blocked.hint),
	);
	assert.equal(machine.sent.filter((event) => event.kind === "job").length, 1);
});

test("an image run is not sent to a machine program older than 1.6.0", async () => {
	const hub = createMachineHub();
	const machineId = newId.machine();
	const machine = link();
	const connectionId = newId.machineConnection();
	hub.connect(machineId, connectionId, machine, version("1.5.0"));
	hub.reportPrograms(machineId, connectionId, readyReport());
	await assert.rejects(
		hub.dispatch(
			host(machineId),
			imageJob(),
			sink(),
			new AbortController().signal,
		),
		(error: unknown) =>
			error instanceof RunnerFailedError &&
			error.failure.detail === imageSentences.machine("笔记本"),
	);
	assert.equal(
		machine.sent.some((event) => event.kind === "job"),
		false,
	);
});

test("reconnecting below 1.6.0 fails an image run instead of resending it", async () => {
	const hub = createMachineHub();
	const machineId = newId.machine();
	const first = link();
	const firstId = newId.machineConnection();
	hub.connect(machineId, firstId, first, version("1.6.0"));
	hub.reportPrograms(machineId, firstId, readyReport());
	const pending = hub.dispatch(
		host(machineId),
		imageJob(),
		sink(),
		new AbortController().signal,
	);
	await sleep(20);
	assert.equal(
		first.sent.some((event) => event.kind === "job"),
		true,
	);
	const second = link();
	const secondId = newId.machineConnection();
	hub.connect(machineId, secondId, second, version("1.5.0"));
	hub.reportPrograms(machineId, secondId, readyReport());
	await assert.rejects(
		pending,
		(error: unknown) =>
			error instanceof RunnerFailedError &&
			error.failure.detail === imageSentences.machine("笔记本"),
	);
	assert.equal(
		second.sent.some((event) => event.kind === "job"),
		false,
	);
});

test("a job waiting on the check is not sent to a connection that already left", async () => {
	const hub = createMachineHub({ graceMs: 30 });
	const machineId = newId.machine();
	const first = link();
	const disconnect = hub.connect(machineId, newId.machineConnection(), first);
	const pending = hub.dispatch(
		host(machineId),
		claudeJob(),
		sink(),
		new AbortController().signal,
	);
	disconnect();
	await Promise.all([assert.rejects(pending, MachineOfflineError), sleep(50)]);
	assert.deepEqual(first.sent, []);
});

test("a job waits through a reconnect and is sent only on the connection that reported ready", async () => {
	const hub = createMachineHub();
	const machineId = newId.machine();
	const first = link();
	const firstId = newId.machineConnection();
	hub.connect(machineId, firstId, first);
	const pending = hub.dispatch(
		host(machineId),
		claudeJob(),
		sink(),
		new AbortController().signal,
	);
	const second = link();
	const secondId = newId.machineConnection();
	hub.connect(machineId, secondId, second);
	await sleep(20);
	assert.equal(
		first.sent.some((event) => event.kind === "job"),
		false,
	);
	assert.equal(
		second.sent.some((event) => event.kind === "job"),
		false,
	);

	assert.equal(hub.reportPrograms(machineId, firstId, readyReport()), false);
	hub.reportPrograms(machineId, secondId, readyReport());
	await sleep(20);
	const job = second.sent.find((event) => event.kind === "job");
	assert.equal(job?.kind, "job");
	if (job?.kind !== "job") return;
	await hub.finish(machineId, job.job.runId, { kind: "replied", reply: "好" });
	assert.deepEqual(await pending, { reply: "好" });
	assert.equal(
		first.sent.some((event) => event.kind === "job"),
		false,
	);
});

test("a job is not handed to a connection that was replaced before the send resumed", async () => {
	const hub = createMachineHub();
	const machineId = newId.machine();
	const first = link();
	const firstId = newId.machineConnection();
	hub.connect(machineId, firstId, first);
	const pending = hub.dispatch(
		host(machineId),
		claudeJob(),
		sink(),
		new AbortController().signal,
	);
	hub.reportPrograms(machineId, firstId, readyReport());
	const second = link();
	const secondId = newId.machineConnection();
	hub.connect(machineId, secondId, second);

	await sleep(20);
	assert.equal(
		first.sent.some((event) => event.kind === "job"),
		false,
	);
	assert.equal(
		second.sent.some((event) => event.kind === "job"),
		false,
	);
	hub.reportPrograms(machineId, secondId, readyReport());
	await sleep(20);
	const job = second.sent.find((event) => event.kind === "job");
	assert.equal(job?.kind, "job");
	if (job?.kind !== "job") return;
	await hub.finish(machineId, job.job.runId, { kind: "replied", reply: "好" });
	assert.deepEqual(await pending, { reply: "好" });
});

test("replacing a connection after a job was sent reruns it on the new connection", async () => {
	const hub = createMachineHub();
	const machineId = newId.machine();
	const first = link();
	const firstId = newId.machineConnection();
	hub.connect(machineId, firstId, first);
	hub.reportPrograms(machineId, firstId, readyReport());
	const pending = hub.dispatch(
		host(machineId),
		claudeJob(),
		sink(),
		new AbortController().signal,
	);
	await sleep(20);
	const second = link();
	const secondId = newId.machineConnection();
	hub.connect(machineId, secondId, second);
	const settled = await Promise.race([
		pending.then(
			() => true,
			() => true,
		),
		sleep(30).then(() => false),
	]);
	assert.equal(settled, false);
	hub.reportPrograms(machineId, secondId, readyReport());
	await sleep(20);
	const resent = second.sent.filter((event) => event.kind === "job");
	assert.equal(resent.length, 1);
	const job = resent[0];
	if (job?.kind !== "job") return;
	await hub.finish(machineId, job.job.runId, {
		kind: "replied",
		reply: "续上了",
	});
	assert.deepEqual(await pending, { reply: "续上了" });
});

test("a live claim keeps the run on the new connection without sending it again", async () => {
	const hub = createMachineHub();
	const machineId = newId.machine();
	const first = link();
	const firstId = newId.machineConnection();
	const disconnect = hub.connect(machineId, firstId, first);
	hub.reportPrograms(machineId, firstId, readyReport());
	const job = claudeJob();
	const pending = hub.dispatch(
		host(machineId),
		job,
		sink(),
		new AbortController().signal,
	);
	await sleep(20);
	disconnect();
	const second = link();
	const secondId = newId.machineConnection();
	hub.connect(machineId, secondId, second);
	assert.deepEqual(
		hub.claim(machineId, secondId, [{ runId: job.runId, phase: "alive" }]),
		[job.runId],
	);
	hub.reportPrograms(machineId, secondId, readyReport());
	await sleep(20);
	assert.equal(
		second.sent.some((event) => event.kind === "job"),
		false,
	);
	assert.equal(
		await hub.finish(machineId, job.runId, { kind: "replied", reply: "还在" }),
		true,
	);
	assert.deepEqual(await pending, { reply: "还在" });
});

test("an exited claim does not rerun, and the original grace still fails it", async () => {
	const hub = createMachineHub({ graceMs: 300 });
	const machineId = newId.machine();
	const first = link();
	const firstId = newId.machineConnection();
	const disconnect = hub.connect(machineId, firstId, first);
	hub.reportPrograms(machineId, firstId, readyReport());
	const job = claudeJob();
	const resumed: boolean[] = [];
	const pending = hub.dispatch(
		host(machineId),
		job,
		sink(),
		new AbortController().signal,
		{
			suspended: () => {},
			resuming: async (_interruptedMs, reran) => {
				resumed.push(reran);
				return undefined;
			},
		},
	);
	const settled = pending.then(
		() => "resolved" as const,
		(error: unknown) => error,
	);
	await sleep(20);
	disconnect();
	const second = link();
	const secondId = newId.machineConnection();
	hub.connect(machineId, secondId, second);
	assert.deepEqual(
		hub.claim(machineId, secondId, [{ runId: job.runId, phase: "exited" }]),
		[job.runId],
	);
	hub.reportPrograms(machineId, secondId, readyReport());
	await sleep(30);
	assert.equal(
		second.sent.some((event) => event.kind === "job"),
		false,
	);
	const error = await Promise.race([
		settled,
		sleep(500).then(() => "hung" as const),
	]);
	assert.ok(error instanceof MachineDisconnectedError);
	assert.deepEqual(resumed, []);
});

test("a delivered exited run does not pin the next drop's grace", async () => {
	const hub = createMachineHub({ graceMs: 1_000 });
	const machineId = newId.machine();
	const firstId = newId.machineConnection();
	const disconnectFirst = hub.connect(machineId, firstId, link());
	hub.reportPrograms(machineId, firstId, readyReport());
	const finished = claudeJob();
	const firstRun = hub.dispatch(
		host(machineId),
		finished,
		sink(),
		new AbortController().signal,
		{ suspended: () => {}, resuming: async () => undefined },
	);
	await sleep(20);
	disconnectFirst();
	const secondId = newId.machineConnection();
	const disconnectSecond = hub.connect(machineId, secondId, link());
	hub.claim(machineId, secondId, [{ runId: finished.runId, phase: "exited" }]);
	hub.reportPrograms(machineId, secondId, readyReport());
	await sleep(700);
	assert.equal(
		await hub.finish(machineId, finished.runId, {
			kind: "replied",
			reply: "交上了",
		}),
		true,
	);
	assert.deepEqual(await firstRun, { reply: "交上了" });
	hub.beat(machineId);
	const next = claudeJob();
	let failed = false;
	const secondRun = hub
		.dispatch(host(machineId), next, sink(), new AbortController().signal)
		.then(
			() => undefined,
			(error: unknown) => {
				failed = error instanceof MachineDisconnectedError;
			},
		);
	await sleep(30);
	disconnectSecond();
	await sleep(400);
	assert.equal(failed, false);
	const outcome = await Promise.race([
		secondRun.then(() => "done" as const),
		sleep(1_500).then(() => "hung" as const),
	]);
	assert.equal(outcome, "done");
	assert.equal(failed, true);
});

test("a result delivered while disconnected keeps the grace for a new mention", async () => {
	const hub = createMachineHub({ graceMs: 500 });
	const machineId = newId.machine();
	const connectionId = newId.machineConnection();
	const disconnect = hub.connect(machineId, connectionId, link());
	hub.reportPrograms(machineId, connectionId, readyReport());
	const finished = claudeJob();
	const first = hub.dispatch(
		host(machineId),
		finished,
		sink(),
		new AbortController().signal,
	);
	await sleep(20);
	disconnect();
	assert.equal(
		await hub.finish(machineId, finished.runId, {
			kind: "replied",
			reply: "交上了",
		}),
		true,
	);
	assert.deepEqual(await first, { reply: "交上了" });
	let failed = false;
	const mentioned = hub
		.dispatch(
			host(machineId),
			claudeJob(),
			sink(),
			new AbortController().signal,
		)
		.then(
			() => undefined,
			(error: unknown) => {
				failed = error instanceof MachineOfflineError;
			},
		);
	await sleep(100);
	assert.equal(failed, false);
	const outcome = await Promise.race([
		mentioned.then(() => "done" as const),
		sleep(800).then(() => "hung" as const),
	]);
	assert.equal(outcome, "done");
	assert.equal(failed, true);
});

test("an unfinished exited run does not shorten a later job's grace", async () => {
	const hub = createMachineHub({ graceMs: 1_000 });
	const machineId = newId.machine();
	const firstId = newId.machineConnection();
	const disconnectFirst = hub.connect(machineId, firstId, link());
	hub.reportPrograms(machineId, firstId, readyReport());
	const finished = claudeJob();
	const first = hub
		.dispatch(host(machineId), finished, sink(), new AbortController().signal)
		.then(
			() => undefined,
			() => undefined,
		);
	await sleep(20);
	disconnectFirst();
	const secondId = newId.machineConnection();
	const disconnectSecond = hub.connect(machineId, secondId, link());
	hub.claim(machineId, secondId, [{ runId: finished.runId, phase: "exited" }]);
	hub.reportPrograms(machineId, secondId, readyReport());
	await sleep(700);
	const next = claudeJob();
	let failed = false;
	const second = hub
		.dispatch(host(machineId), next, sink(), new AbortController().signal)
		.then(
			() => undefined,
			(error: unknown) => {
				failed = error instanceof MachineDisconnectedError;
			},
		);
	await sleep(30);
	hub.beat(machineId);
	disconnectSecond();
	await sleep(400);
	assert.equal(failed, false);
	const outcome = await Promise.race([
		second.then(() => "done" as const),
		sleep(1_500).then(() => "hung" as const),
	]);
	assert.equal(outcome, "done");
	assert.equal(failed, true);
	await first;
});

test("a fresh drop keeps mentions queued until the new deadline", async () => {
	const hub = createMachineHub({ graceMs: 1_000 });
	const machineId = newId.machine();
	const firstId = newId.machineConnection();
	const disconnectFirst = hub.connect(machineId, firstId, link());
	hub.reportPrograms(machineId, firstId, readyReport());
	const finished = claudeJob();
	const first = hub
		.dispatch(host(machineId), finished, sink(), new AbortController().signal)
		.then(
			() => undefined,
			() => undefined,
		);
	await sleep(20);
	disconnectFirst();
	const secondId = newId.machineConnection();
	const disconnectSecond = hub.connect(machineId, secondId, link());
	hub.claim(machineId, secondId, [{ runId: finished.runId, phase: "exited" }]);
	hub.reportPrograms(machineId, secondId, readyReport());
	await sleep(700);
	hub.beat(machineId);
	const dropped = hub
		.dispatch(
			host(machineId),
			claudeJob(),
			sink(),
			new AbortController().signal,
		)
		.then(
			() => undefined,
			() => undefined,
		);
	await sleep(30);
	disconnectSecond();
	await sleep(400);
	let rejected = false;
	const mentioned = hub
		.dispatch(
			host(machineId),
			claudeJob(),
			sink(),
			new AbortController().signal,
		)
		.then(
			() => undefined,
			() => {
				rejected = true;
			},
		);
	await sleep(150);
	assert.equal(rejected, false);
	await sleep(1_200);
	assert.equal(rejected, true);
	await Promise.all([first, dropped, mentioned]);
});

test("a failed resume cancels the reattached child", async () => {
	const hub = createMachineHub({ graceMs: 30_000 });
	const machineId = newId.machine();
	const firstId = newId.machineConnection();
	const disconnect = hub.connect(machineId, firstId, link());
	hub.reportPrograms(machineId, firstId, readyReport());
	const job = claudeJob();
	const pending = hub
		.dispatch(host(machineId), job, sink(), new AbortController().signal, {
			suspended: () => {},
			resuming: async () => {
				throw new Error("resume failed");
			},
		})
		.then(
			() => "resolved" as const,
			(error: unknown) => error,
		);
	await sleep(20);
	disconnect();
	const child = new AbortController();
	let aborted = false;
	child.signal.addEventListener("abort", () => {
		aborted = true;
	});
	const second = link();
	const send = second.send;
	second.send = (event) => {
		send(event);
		if (event.kind === "cancel" && event.runId === job.runId) child.abort();
	};
	const secondId = newId.machineConnection();
	hub.connect(machineId, secondId, second);
	hub.claim(machineId, secondId, [{ runId: job.runId, phase: "alive" }]);
	await sleep(30);
	assert.equal(aborted, true);
	assert.ok(
		second.sent.some(
			(event) => event.kind === "cancel" && event.runId === job.runId,
		),
	);
	const error = await pending;
	assert.ok(error instanceof RunnerFailedError);
});

test("a result posted while the run is held still finishes it", async () => {
	const hub = createMachineHub();
	const machineId = newId.machine();
	const machine = link();
	const connectionId = newId.machineConnection();
	const disconnect = hub.connect(machineId, connectionId, machine);
	hub.reportPrograms(machineId, connectionId, readyReport());
	const job = claudeJob();
	const pending = hub.dispatch(
		host(machineId),
		job,
		sink(),
		new AbortController().signal,
	);
	await sleep(20);
	disconnect();
	assert.equal(
		await hub.steps(machineId, job.runId, {
			batch: 0,
			steps: [{ kind: "note", text: "还在写" }],
		}),
		true,
	);
	assert.equal(
		await hub.finish(machineId, job.runId, {
			kind: "replied",
			reply: "赶在重连前",
		}),
		true,
	);
	assert.deepEqual(await pending, { reply: "赶在重连前" });
});

test("a claim names only the runs the server still holds", async () => {
	const hub = createMachineHub();
	const machineId = newId.machine();
	const first = link();
	const firstId = newId.machineConnection();
	const disconnect = hub.connect(machineId, firstId, first);
	hub.reportPrograms(machineId, firstId, readyReport());
	const job = claudeJob();
	const pending = hub.dispatch(
		host(machineId),
		job,
		sink(),
		new AbortController().signal,
	);
	await sleep(20);
	disconnect();
	const secondId = newId.machineConnection();
	hub.connect(machineId, secondId, link());
	assert.deepEqual(
		hub.claim(machineId, secondId, [
			{ runId: job.runId, phase: "alive" },
			{ runId: newId.run(), phase: "alive" },
		]),
		[job.runId],
	);
	await hub.finish(machineId, job.runId, { kind: "replied", reply: "留下了" });
	assert.deepEqual(await pending, { reply: "留下了" });
});

test("a sent job fails as disconnected only after the grace period", async () => {
	const hub = createMachineHub({ graceMs: 40 });
	const machineId = newId.machine();
	const machine = link();
	const connectionId = newId.machineConnection();
	const disconnect = hub.connect(machineId, connectionId, machine);
	hub.reportPrograms(machineId, connectionId, readyReport());
	const pending = hub.dispatch(
		host(machineId),
		claudeJob(),
		sink(),
		new AbortController().signal,
	);
	await sleep(10);
	disconnect();
	await Promise.all([
		assert.rejects(pending, MachineDisconnectedError),
		sleep(80),
	]);
});

test("a program report from a replaced connection does not mark the new one ready", () => {
	const hub = createMachineHub();
	const machineId = newId.machine();
	const firstId = newId.machineConnection();
	hub.connect(machineId, firstId, link());
	const secondId = newId.machineConnection();
	hub.connect(machineId, secondId, link());

	assert.equal(hub.reportPrograms(machineId, firstId, readyReport()), false);
	assert.equal(hub.status(machineId).programs["claude-code"].state, "checking");
	assert.equal(hub.reportPrograms(machineId, secondId, readyReport()), true);
	assert.equal(hub.status(machineId).programs["claude-code"].state, "ready");
});

test("a run that waited during grace is resumed before its first send", async () => {
	const hub = createMachineHub({ graceMs: 120_000 });
	const machineId = newId.machine();
	hub.noteGrace(machineId, Date.now() + 120_000);
	const calls: string[] = [];
	const pending = hub.dispatch(
		host(machineId),
		claudeJob(),
		sink(),
		new AbortController().signal,
		{
			suspended: () => {
				calls.push("suspended");
			},
			resuming: async (_interruptedMs, reran) => {
				calls.push(reran ? "reran" : "continued");
				return reran ? { prompt: "fresh", systemPrompt: "again" } : undefined;
			},
		},
		{ kind: "started", since: Date.now(), deadline: Date.now() + 120_000 },
	);
	await sleep(20);
	assert.deepEqual(calls, []);
	const machine = link();
	const connectionId = newId.machineConnection();
	hub.connect(machineId, connectionId, machine);
	hub.reportPrograms(machineId, connectionId, readyReport());
	await sleep(20);
	assert.deepEqual(calls, ["reran"]);
	const sent = machine.sent.find((event) => event.kind === "job");
	assert.equal(sent?.kind, "job");
	if (sent?.kind !== "job") return;
	assert.equal(sent.job.prompt, "fresh");
	await hub.finish(machineId, sent.job.runId, { kind: "replied", reply: "好" });
	assert.deepEqual(await pending, { reply: "好" });
});

test("grace is counted from the last heartbeat", async () => {
	let clock = 10_000;
	const hub = createMachineHub({ graceMs: 120_000, now: () => clock });
	const machineId = newId.machine();
	const machine = link();
	const connectionId = newId.machineConnection();
	const disconnect = hub.connect(machineId, connectionId, machine);
	hub.reportPrograms(machineId, connectionId, readyReport());
	let deadline = "";
	const controller = new AbortController();
	const pending = hub.dispatch(
		host(machineId),
		claudeJob(),
		sink(),
		controller.signal,
		{
			suspended: (_since, until) => {
				deadline = until;
			},
			resuming: async () => undefined,
		},
	);
	await sleep(20);
	clock = 25_000;
	hub.beat(machineId);
	clock = 40_000;
	disconnect();
	await sleep(10);
	assert.equal(deadline, new Date(25_000 + 120_000).toISOString());
	controller.abort();
	await pending.catch(() => undefined);
});

test("a stop during resume does not send the job", async () => {
	const hub = createMachineHub();
	const machineId = newId.machine();
	const machine = link();
	const connectionId = newId.machineConnection();
	hub.connect(machineId, connectionId, machine);
	hub.reportPrograms(machineId, connectionId, readyReport());
	const controller = new AbortController();
	const pending = hub.dispatch(
		host(machineId),
		claudeJob(),
		sink(),
		controller.signal,
		{
			suspended: () => {},
			resuming: async () => {
				controller.abort();
				await sleep(30);
				return undefined;
			},
		},
		{ kind: "queued", since: Date.now() - 1_000 },
	);
	await assert.rejects(pending);
	assert.equal(
		machine.sent.some((event) => event.kind === "job"),
		false,
	);
});

test("a disconnect during resume sends the job on the connection that is still up", async () => {
	const hub = createMachineHub({ graceMs: 5_000 });
	const machineId = newId.machine();
	const first = link();
	const firstId = newId.machineConnection();
	const disconnect = hub.connect(machineId, firstId, first);
	hub.reportPrograms(machineId, firstId, readyReport());
	const pending = hub.dispatch(
		host(machineId),
		claudeJob(),
		sink(),
		new AbortController().signal,
		{
			suspended: () => {},
			resuming: async () => {
				disconnect();
				await sleep(20);
				return { prompt: "fresh", systemPrompt: "again" };
			},
		},
		{ kind: "queued", since: Date.now() - 1_000 },
	);
	await sleep(40);
	assert.equal(
		first.sent.some((event) => event.kind === "job"),
		false,
	);
	const second = link();
	const secondId = newId.machineConnection();
	hub.connect(machineId, secondId, second);
	hub.reportPrograms(machineId, secondId, readyReport());
	await sleep(30);
	const sent = second.sent.find((event) => event.kind === "job");
	assert.equal(sent?.kind, "job");
	if (sent?.kind !== "job") return;
	assert.equal(sent.job.prompt, "fresh");
	await hub.finish(machineId, sent.job.runId, { kind: "replied", reply: "好" });
	assert.deepEqual(await pending, { reply: "好" });
});

test("a result posted while redispatch is writing the resume settles the run without rerunning it", async () => {
	const hub = createMachineHub();
	const machineId = newId.machine();
	const job = claudeJob();
	const gate = Promise.withResolvers<
		{ prompt: string; systemPrompt: string } | undefined
	>();
	const now = Date.now();
	hub.noteGrace(machineId, now + 120_000);
	const pending = hub.dispatch(
		host(machineId),
		job,
		sink(),
		new AbortController().signal,
		{
			suspended: () => {},
			resuming: () => gate.promise,
		},
		{ kind: "started", since: now, deadline: now + 120_000 },
	);
	const machine = link();
	const connectionId = newId.machineConnection();
	hub.connect(machineId, connectionId, machine);
	hub.reportPrograms(machineId, connectionId, readyReport());

	assert.equal(
		await hub.finish(machineId, job.runId, {
			kind: "replied",
			reply: "先交上了",
		}),
		true,
	);
	assert.deepEqual(await pending, { reply: "先交上了" });

	gate.resolve({ prompt: "fresh", systemPrompt: "again" });
	await sleep(20);
	assert.equal(
		machine.sent.some((event) => event.kind === "job"),
		false,
	);
});

test("stopping a held run while redispatch is writing the resume leaves no ghost in held", async () => {
	const hub = createMachineHub();
	const machineId = newId.machine();
	const job = claudeJob();
	const controller = new AbortController();
	const gate = Promise.withResolvers<undefined>();
	let resumeCalls = 0;
	const now = Date.now();
	hub.noteGrace(machineId, now + 120_000);
	const pending = hub.dispatch(
		host(machineId),
		job,
		sink(),
		controller.signal,
		{
			suspended: () => {},
			resuming: () => {
				resumeCalls += 1;
				return gate.promise;
			},
		},
		{ kind: "started", since: now, deadline: now + 120_000 },
	);
	const firstId = newId.machineConnection();
	hub.connect(machineId, firstId, link());
	hub.reportPrograms(machineId, firstId, readyReport());
	assert.equal(resumeCalls, 1);

	controller.abort();
	await assert.rejects(pending);
	gate.resolve(undefined);
	await sleep(20);

	assert.equal(
		await hub.steps(machineId, job.runId, { batch: 0, steps: [] }),
		false,
	);
	const secondId = newId.machineConnection();
	hub.connect(machineId, secondId, link());
	hub.reportPrograms(machineId, secondId, readyReport());
	await sleep(20);
	assert.equal(resumeCalls, 1);
});

test("revoking a machine while redispatch is writing the resume fails the run as revoked", async () => {
	const hub = createMachineHub();
	const machineId = newId.machine();
	const job = claudeJob();
	const gate = Promise.withResolvers<undefined>();
	const now = Date.now();
	hub.noteGrace(machineId, now + 120_000);
	const pending = hub.dispatch(
		host(machineId),
		job,
		sink(),
		new AbortController().signal,
		{
			suspended: () => {},
			resuming: () => gate.promise,
		},
		{ kind: "started", since: now, deadline: now + 120_000 },
	);
	const connectionId = newId.machineConnection();
	hub.connect(machineId, connectionId, link());
	hub.reportPrograms(machineId, connectionId, readyReport());

	hub.drop(machineId);
	await assert.rejects(pending, MachineRevokedError);
	gate.resolve(undefined);
	await sleep(20);
	assert.equal(
		await hub.steps(machineId, job.runId, { batch: 0, steps: [] }),
		false,
	);
});

test("replacing a connection while redispatch is writing the resume sends the held run on the new connection", async () => {
	const hub = createMachineHub();
	const machineId = newId.machine();
	const job = claudeJob();
	let calls = 0;
	const firstGate = Promise.withResolvers<
		{ prompt: string; systemPrompt: string } | undefined
	>();
	const now = Date.now();
	hub.noteGrace(machineId, now + 120_000);
	const pending = hub.dispatch(
		host(machineId),
		job,
		sink(),
		new AbortController().signal,
		{
			suspended: () => {},
			resuming: async () => {
				calls += 1;
				return calls === 1
					? firstGate.promise
					: { prompt: "fresh", systemPrompt: "again" };
			},
		},
		{ kind: "started", since: now, deadline: now + 120_000 },
	);
	const first = link();
	const firstId = newId.machineConnection();
	hub.connect(machineId, firstId, first);
	hub.reportPrograms(machineId, firstId, readyReport());

	const second = link();
	const secondId = newId.machineConnection();
	hub.connect(machineId, secondId, second);
	hub.reportPrograms(machineId, secondId, readyReport());

	firstGate.resolve({ prompt: "stale", systemPrompt: "stale" });
	await sleep(30);
	assert.equal(
		first.sent.some((event) => event.kind === "job"),
		false,
	);
	const sent = second.sent.find((event) => event.kind === "job");
	assert.equal(sent?.kind, "job");
	if (sent?.kind !== "job") return;
	assert.equal(sent.job.prompt, "fresh");
	await hub.finish(machineId, job.runId, { kind: "replied", reply: "好" });
	assert.deepEqual(await pending, { reply: "好" });
});

test("marking a machine stopped refuses new dispatches before the stream closes", async () => {
	const hub = createMachineHub({ graceMs: 40 });
	const machineId = newId.machine();
	const machine = link();
	const connectionId = newId.machineConnection();
	const disconnect = hub.connect(machineId, connectionId, machine);
	hub.reportPrograms(machineId, connectionId, readyReport());

	hub.markStopped(machineId);
	assert.equal(hub.isOnline(machineId), false);
	await assert.rejects(
		hub.dispatch(
			host(machineId),
			claudeJob(),
			sink(),
			new AbortController().signal,
		),
		MachineOfflineError,
	);
	disconnect();
	assert.equal(
		machine.sent.some((event) => event.kind === "job"),
		false,
	);
});
