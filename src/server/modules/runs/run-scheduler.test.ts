import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type {
	AgentMember,
	HumanMember,
	TimelineEvent,
} from "../../../../packages/contract/src/events.ts";
import { Handle } from "../../../../packages/contract/src/events.ts";
import {
	type MemberId,
	newId,
	type RunId,
} from "../../../../packages/contract/src/ids.ts";
import type {
	MachineEvent,
	MachineJob,
} from "../../../../packages/contract/src/machine-api.ts";
import { defaultClaudePermissions } from "../../../../packages/contract/src/permissions.ts";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import {
	emptyRoom,
	reduceRoom,
} from "../../../../packages/contract/src/room.ts";
import { createLogger } from "../../../runtime/log.ts";
import type { AgentRunner } from "../../../runtime/runner.ts";
import { type DeliveryRecord, defaultOrgId } from "../../store.ts";
import { createMachineHub, MachineDisconnectedError } from "./machines.ts";
import { createRunScheduler, type RunTarget } from "./runs.ts";

const log = createLogger(() => {});
const noMachine = {
	dispatch: () => Promise.reject(new Error("this run is not on a machine")),
};

const until = async (ready: () => boolean) => {
	const deadline = Date.now() + 2_000;
	while (!ready()) {
		assert.ok(Date.now() <= deadline, "the scheduler did not settle");
		await delay(5);
	}
};

type Target = RunTarget & { events: TimelineEvent[] };

const createTarget = (): Target => {
	const ownerId = newId.member();
	const delivery: DeliveryRecord = {
		id: newId.delivery(),
		title: "Ship the beta",
		brief: "",
		ownerId,
		createdAt: "2026-01-01T00:00:00.000Z",
		orgId: defaultOrgId,
	};
	let state = emptyRoom;
	const events: TimelineEvent[] = [];
	return {
		delivery,
		events,
		state: () => state,
		append: async (bodies) => {
			const resolved = typeof bodies === "function" ? bodies(state) : bodies;
			const at = new Date().toISOString();
			const appended = resolved.map(
				(body, index): TimelineEvent => ({
					deliveryId: delivery.id,
					seq: state.lastSeq + 1 + index,
					at,
					...body,
				}),
			);
			state = appended.reduce(reduceRoom, state);
			events.push(...appended);
			return appended;
		},
	};
};

const agent = (id: MemberId, handle: string): AgentMember => ({
	id,
	kind: "agent",
	handle: Handle.parse(handle),
	displayName: handle,
	agent: {
		runner: "claude-code",
		model: "claude-haiku-5-5",
		host: { kind: "server" },
		permissions: defaultClaudePermissions,
	},
});

const claudeId = newId.member();
const claude = agent(claudeId, "claude");

const owner = (id: MemberId): HumanMember => ({
	id,
	kind: "human",
	handle: Handle.parse("ana"),
	displayName: "Ana",
	userId: newId.user(),
	role: "owner",
});

const seed = (target: Target, members: readonly AgentMember[] = [claude]) => {
	target.append([
		{ kind: "member.joined", member: owner(target.delivery.ownerId) },
		...members.map((member) => ({
			kind: "member.joined" as const,
			member,
		})),
	]);
	const messageId = newId.message();
	target.append([
		{
			kind: "message.posted",
			message: {
				id: messageId,
				authorId: target.delivery.ownerId,
				body: "@claude please ship",
				mentions: members.map((member) => member.id),
			},
		},
	]);
	return messageId;
};

const queue = (
	target: Target,
	agentId: MemberId,
	messageId: ReturnType<typeof seed>,
) => {
	const run = { id: newId.run(), agentId, triggerMessageId: messageId };
	target.append([{ kind: "run.queued", run }]);
	return run;
};

const outcomeOf = (events: readonly TimelineEvent[], runId: RunId) => {
	const finished = events.find(
		(event) => event.kind === "run.finished" && event.runId === runId,
	);
	return finished?.kind === "run.finished" ? finished.outcome : undefined;
};

const seqOf = (
	events: readonly TimelineEvent[],
	kind: "run.started" | "run.finished",
	runId: RunId,
) => events.find((event) => event.kind === kind && event.runId === runId)?.seq;

const schedulerFor = (runner: AgentRunner) =>
	createRunScheduler({
		runners: { "claude-code": runner },
		machines: noMachine,
		log,
	});

test("a server run receives the workspace and records the reply", async (t) => {
	const target = createTarget();
	const messageId = seed(target);
	let seen = { rootPath: "", prompt: "" };
	const scheduler = schedulerFor(async (request, emit) => {
		seen = { rootPath: request.workspace.rootPath, prompt: request.prompt };
		emit({ kind: "note", text: "Working." });
		return { reply: "Shipped." };
	});
	t.after(() => scheduler.shutdown());
	const run = queue(target, claudeId, messageId);

	scheduler.enqueue(target, run);
	await until(() => outcomeOf(target.events, run.id) !== undefined);

	assert.ok(seen.rootPath.includes("workspaces"));
	assert.match(seen.prompt, /@claude please ship/);
	const reply = target.events.find(
		(event) =>
			event.kind === "message.posted" && event.message.body === "Shipped.",
	);
	assert.equal(reply?.kind, "message.posted");
	if (reply?.kind !== "message.posted") return;
	assert.deepEqual(outcomeOf(target.events, run.id), {
		kind: "succeeded",
		replyMessageId: reply.message.id,
	});
	const started = seqOf(target.events, "run.started", run.id) ?? 0;
	const finished = seqOf(target.events, "run.finished", run.id) ?? 0;
	assert.ok(started < reply.seq && reply.seq < finished);
});

test("a run reads the shared agreement, and the next agent sees its field patch", async (t) => {
	const target = createTarget();
	const reviewerId = newId.member();
	const reviewer = agent(reviewerId, "reviewer");
	const messageId = seed(target, [claude, reviewer]);
	await target.append([
		{
			kind: "context.patched",
			authorId: target.delivery.ownerId,
			patches: [
				{
					op: "set",
					field: "focus",
					value: "周五中午前，发布付费功能的内测版",
				},
				{ op: "set", field: "summary", value: "Ship it whenever." },
			],
		},
	]);
	const seen: string[] = [];
	const scheduler = schedulerFor(async (request) => {
		seen.push(request.prompt);
		if (seen.length === 1) {
			return {
				reply: [
					"已记下下一步。",
					"```pupa-context",
					JSON.stringify({
						patches: [{ op: "advance-focus", focus: "给内部 20 人发使用说明" }],
					}),
					"```",
				].join("\n"),
			};
		}
		return { reply: "第二位看到了。" };
	});
	t.after(() => scheduler.shutdown());
	const first = queue(target, claudeId, messageId);

	scheduler.enqueue(target, first);
	await until(() => outcomeOf(target.events, first.id) !== undefined);

	assert.match(
		seen[0] ?? "",
		/Current focus: 周五中午前，发布付费功能的内测版/,
	);
	assert.match(seen[0] ?? "", /not a source of truth/);
	assert.match(seen[0] ?? "", /Ship it whenever\./);
	assert.equal(target.state().context.focus, "给内部 20 人发使用说明");
	assert.deepEqual(target.state().context.decisions, [
		"周五中午前，发布付费功能的内测版",
	]);
	const posted = target.events.find(
		(event) =>
			event.kind === "message.posted" &&
			event.message.body === "已记下下一步。",
	);
	assert.equal(posted?.kind, "message.posted");

	const followUp = newId.message();
	await target.append([
		{
			kind: "message.posted",
			message: {
				id: followUp,
				authorId: target.delivery.ownerId,
				body: "@reviewer 看约定",
				mentions: [reviewerId],
			},
		},
	]);
	const second = queue(target, reviewerId, followUp);
	scheduler.enqueue(target, second);
	await until(() => outcomeOf(target.events, second.id) !== undefined);

	assert.match(seen[1] ?? "", /Current focus: 给内部 20 人发使用说明/);
	assert.match(seen[1] ?? "", /Decisions:\n- 周五中午前，发布付费功能的内测版/);
});

test("a run that has started keeps the prompt it was given", async (t) => {
	const target = createTarget();
	const messageId = seed(target);
	await target.append([
		{
			kind: "context.patched",
			authorId: target.delivery.ownerId,
			patches: [{ op: "set", field: "focus", value: "先写公告" }],
		},
	]);
	let seen = "";
	let release = () => {};
	const hold = new Promise<void>((resolve) => {
		release = resolve;
	});
	const scheduler = schedulerFor(async (request) => {
		seen = request.prompt;
		await hold;
		return { reply: "仍用开始时的约定。" };
	});
	t.after(() => scheduler.shutdown());
	const run = queue(target, claudeId, messageId);

	scheduler.enqueue(target, run);
	try {
		await until(() => seen !== "");
		await target.append([
			{
				kind: "context.patched",
				authorId: target.delivery.ownerId,
				patches: [{ op: "advance-focus", focus: "中途改掉的焦点" }],
			},
		]);
		assert.match(seen, /Current focus: 先写公告/);
		assert.doesNotMatch(seen, /中途改掉的焦点/);
		assert.equal(target.state().context.focus, "中途改掉的焦点");
	} finally {
		release();
	}
	await until(() => outcomeOf(target.events, run.id) !== undefined);

	assert.match(seen, /Current focus: 先写公告/);
	assert.doesNotMatch(seen, /中途改掉的焦点/);
});

test("an agent does not apply an index patch after the list it read changes", async (t) => {
	const target = createTarget();
	const messageId = seed(target);
	await target.append([
		{
			kind: "context.patched",
			authorId: target.delivery.ownerId,
			patches: [{ op: "set-list", field: "constraints", value: ["A", "B"] }],
		},
	]);
	let release = () => {};
	const hold = new Promise<void>((resolve) => {
		release = resolve;
	});
	let reading = false;
	const scheduler = schedulerFor(async () => {
		reading = true;
		await hold;
		return {
			reply: [
				"我改了第一条。",
				"```pupa-context",
				JSON.stringify({
					patches: [
						{ op: "replace", field: "constraints", index: 0, value: "Z" },
					],
				}),
				"```",
			].join("\n"),
		};
	});
	t.after(() => scheduler.shutdown());
	const run = queue(target, claudeId, messageId);

	scheduler.enqueue(target, run);
	try {
		await until(() => reading);
		await target.append([
			{
				kind: "context.patched",
				authorId: target.delivery.ownerId,
				patches: [{ op: "set-list", field: "constraints", value: ["B"] }],
			},
		]);
	} finally {
		release();
	}
	await until(() => outcomeOf(target.events, run.id) !== undefined);

	assert.deepEqual(target.state().context.constraints, ["B"]);
	const reply = target.events.find(
		(event) =>
			event.kind === "message.posted" &&
			event.message.body.startsWith("我改了第一条。"),
	);
	assert.equal(reply?.kind, "message.posted");
	assert.equal(
		reply?.kind === "message.posted" && reply.message.body,
		"我改了第一条。\n\n这次没有改约定。",
	);
	assert.equal(
		target.events.some(
			(event) =>
				event.kind === "context.patched" &&
				event.patches.some(
					(patch) => patch.op === "replace" && patch.value === "Z",
				),
		),
		false,
	);
});

test("an agent rebuilds its index patch after a list edit that lands as the append starts", async (t) => {
	const target = createTarget();
	const messageId = seed(target);
	await target.append([
		{
			kind: "context.patched",
			authorId: target.delivery.ownerId,
			patches: [{ op: "set-list", field: "constraints", value: ["A", "B"] }],
		},
	]);
	let release = () => {};
	const hold = new Promise<void>((resolve) => {
		release = resolve;
	});
	let reading = false;
	const scheduler = schedulerFor(async () => {
		reading = true;
		await hold;
		return {
			reply: [
				"我改了第一条。",
				"```pupa-context",
				JSON.stringify({
					patches: [
						{ op: "replace", field: "constraints", index: 0, value: "Z" },
					],
				}),
				"```",
			].join("\n"),
		};
	});
	t.after(() => scheduler.shutdown());
	const append = target.append.bind(target);
	let landed = false;
	target.append = async (bodies) => {
		if (landed) {
			landed = false;
			await append([
				{
					kind: "context.patched",
					authorId: target.delivery.ownerId,
					patches: [{ op: "set-list", field: "constraints", value: ["B"] }],
				},
			]);
		}
		return append(bodies);
	};
	const run = queue(target, claudeId, messageId);

	scheduler.enqueue(target, run);
	try {
		await until(() => reading);
		landed = true;
	} finally {
		release();
	}
	await until(() => outcomeOf(target.events, run.id) !== undefined);

	assert.deepEqual(target.state().context.constraints, ["B"]);
	assert.equal(
		target.events.some(
			(event) =>
				event.kind === "context.patched" &&
				event.patches.some(
					(patch) => patch.op === "replace" && patch.value === "Z",
				),
		),
		false,
	);
});

test("a run whose agent is missing fails after it is marked started", async (t) => {
	const target = createTarget();
	const messageId = seed(target);
	const scheduler = schedulerFor(async () => ({ reply: "unused" }));
	t.after(() => scheduler.shutdown());
	const run = queue(target, newId.member(), messageId);

	scheduler.enqueue(target, run);
	await until(() => outcomeOf(target.events, run.id) !== undefined);

	assert.ok(seqOf(target.events, "run.started", run.id));
	assert.deepEqual(outcomeOf(target.events, run.id), {
		kind: "failed",
		failure: {
			reason: "agent",
			detail: "The agent or the message that started this run is missing.",
		},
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
	return { runner, releases };
};

test("one agent's next run starts only after the previous one finishes", async (t) => {
	const gated = gatedRunner();
	const scheduler = schedulerFor(gated.runner);
	t.after(() => scheduler.shutdown());
	const target = createTarget();
	const messageId = seed(target);
	const first = queue(target, claudeId, messageId);
	const second = queue(target, claudeId, messageId);

	scheduler.enqueue(target, first);
	scheduler.enqueue(target, second);
	await until(
		() => seqOf(target.events, "run.started", first.id) !== undefined,
	);

	assert.equal(seqOf(target.events, "run.started", second.id), undefined);
	assert.equal(gated.releases.length, 1);
	gated.releases[0]?.();
	await until(
		() => seqOf(target.events, "run.started", second.id) !== undefined,
	);
	assert.ok(
		(seqOf(target.events, "run.finished", first.id) ??
			Number.POSITIVE_INFINITY) <
			(seqOf(target.events, "run.started", second.id) ?? 0),
	);
});

test("two agents run at the same time", async (t) => {
	const gated = gatedRunner();
	const scheduler = schedulerFor(gated.runner);
	t.after(() => scheduler.shutdown());
	const target = createTarget();
	const codex = agent(newId.member(), "codex");
	const messageId = seed(target, [claude, codex]);
	const first = queue(target, claudeId, messageId);
	const other = queue(target, codex.id, messageId);

	scheduler.enqueue(target, first);
	scheduler.enqueue(target, other);
	await until(() => gated.releases.length === 2);

	assert.equal(outcomeOf(target.events, first.id), undefined);
	assert.equal(outcomeOf(target.events, other.id), undefined);
	for (const release of gated.releases) release();
	await until(
		() =>
			outcomeOf(target.events, first.id)?.kind === "succeeded" &&
			outcomeOf(target.events, other.id)?.kind === "succeeded",
	);
});

test("cancelling a queued run skips it and keeps the agent's later run behind the one in progress", async (t) => {
	const gated = gatedRunner();
	const scheduler = schedulerFor(gated.runner);
	t.after(() => scheduler.shutdown());
	const target = createTarget();
	const messageId = seed(target);
	const first = queue(target, claudeId, messageId);
	const second = queue(target, claudeId, messageId);
	const third = queue(target, claudeId, messageId);

	scheduler.enqueue(target, first);
	scheduler.enqueue(target, second);
	scheduler.enqueue(target, third);
	await until(
		() => seqOf(target.events, "run.started", first.id) !== undefined,
	);
	scheduler.cancel(second.id);
	await until(() => outcomeOf(target.events, second.id)?.kind === "cancelled");

	assert.equal(seqOf(target.events, "run.started", second.id), undefined);
	assert.equal(seqOf(target.events, "run.started", third.id), undefined);
	assert.equal(outcomeOf(target.events, first.id), undefined);
	gated.releases[0]?.();
	await until(
		() => seqOf(target.events, "run.started", third.id) !== undefined,
	);
	assert.ok(
		(seqOf(target.events, "run.finished", first.id) ??
			Number.POSITIVE_INFINITY) <
			(seqOf(target.events, "run.started", third.id) ?? 0),
	);
	assert.equal(seqOf(target.events, "run.started", second.id), undefined);
});

test("shutdown cancels a run that is still in progress", async () => {
	const scheduler = schedulerFor(
		({ signal }) =>
			new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason), {
					once: true,
				});
			}),
	);
	const target = createTarget();
	const messageId = seed(target);
	const run = queue(target, claudeId, messageId);
	scheduler.enqueue(target, run);
	await until(() => seqOf(target.events, "run.started", run.id) !== undefined);

	await scheduler.shutdown();

	assert.deepEqual(outcomeOf(target.events, run.id), { kind: "cancelled" });
});

test("a machine job carries the agent's saved permissions", async (t) => {
	const target = createTarget();
	const id = newId.member();
	const member: AgentMember = {
		id,
		kind: "agent",
		handle: Handle.parse("claude"),
		displayName: "claude",
		agent: {
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: {
				kind: "machine",
				machineId: newId.machine(),
				machineName: "laptop",
			},
			permissions: {
				...defaultClaudePermissions,
				permissionMode: "plan",
			},
		},
	};
	const messageId = seed(target, [member]);
	let seen: MachineJob | undefined;
	const scheduler = createRunScheduler({
		runners: { "claude-code": async () => ({ reply: "unused" }) },
		machines: {
			dispatch: async (_host, job) => {
				seen = job;
				return { reply: "Ran on the laptop." };
			},
		},
		log,
	});
	t.after(() => scheduler.shutdown());
	const run = queue(target, id, messageId);
	scheduler.enqueue(target, run);
	await until(() => outcomeOf(target.events, run.id) !== undefined);

	assert.equal(seen?.agent.runner, "claude-code");
	if (seen?.agent.runner !== "claude-code") return;
	assert.equal(seen.agent.permissions.permissionMode, "plan");
	assert.equal(outcomeOf(target.events, run.id)?.kind, "succeeded");
});

test("a restart adopts two runs, and the second still resumes after the machine is already back", async (t) => {
	const target = createTarget();
	const machineId = newId.machine();
	const agentId = newId.member();
	const humanId = newId.member();
	await target.append([
		{
			kind: "member.joined",
			member: owner(humanId),
		},
		{
			kind: "member.joined",
			member: {
				id: agentId,
				kind: "agent",
				handle: Handle.parse("claude"),
				displayName: "Claude",
				agent: {
					runner: "claude-code",
					model: "claude-haiku-5-5",
					host: { kind: "machine", machineId, machineName: "laptop" },
					permissions: defaultClaudePermissions,
				},
			},
		},
	]);
	const pairs = [0, 1, 2].map((index) => ({
		index,
		messageId: newId.message(),
		runId: newId.run(),
	}));
	await target.append(
		pairs.map((pair) => ({
			kind: "message.posted" as const,
			message: {
				id: pair.messageId,
				authorId: humanId,
				body: `@claude ${pair.index}`,
				mentions: [agentId],
			},
		})),
	);
	await target.append(
		pairs.flatMap((pair) => {
			const queued = {
				kind: "run.queued" as const,
				run: {
					id: pair.runId,
					agentId,
					triggerMessageId: pair.messageId,
				},
			};
			const waiting = {
				kind: "run.waiting" as const,
				runId: pair.runId,
				since: "2026-11-28T00:00:00.000Z",
				deadline: "2026-11-28T00:02:00.000Z",
			};
			return pair.index === 2
				? [queued, waiting]
				: [
						queued,
						{ kind: "run.started" as const, runId: pair.runId },
						waiting,
					];
		}),
	);
	const sent: MachineEvent[] = [];
	const hub = createMachineHub();
	const connectionId = newId.machineConnection();
	hub.connect(machineId, connectionId, {
		send: (event) => {
			sent.push(event);
		},
		close: () => {},
		abort: () => {},
	});
	hub.reportPrograms(machineId, connectionId, readyReport());
	const scheduler = createRunScheduler({
		runners: {
			"claude-code": () => Promise.reject(new Error("runs on the machine")),
		},
		machines: hub,
		log,
	});
	t.after(() => scheduler.shutdown());
	for (const pair of pairs) {
		scheduler.adopt(target, {
			id: pair.runId,
			agentId,
			triggerMessageId: pair.messageId,
		});
	}
	const jobs = () => sent.filter((event) => event.kind === "job");
	await until(() => jobs().length === 1);
	const first = jobs()[0];
	if (first?.kind !== "job") return;
	await hub.finish(machineId, first.job.runId, {
		kind: "replied",
		reply: "一",
	});
	await until(() => jobs().length === 2);
	const second = jobs()[1];
	if (second?.kind !== "job") return;
	await hub.finish(machineId, second.job.runId, {
		kind: "replied",
		reply: "二",
	});
	await until(() => jobs().length === 3);
	const third = jobs()[2];
	if (third?.kind !== "job") return;
	await hub.finish(machineId, third.job.runId, {
		kind: "replied",
		reply: "三",
	});
	await until(
		() =>
			target.events.filter((event) => event.kind === "run.finished").length ===
			3,
	);
	const resumed = target.events.filter((event) => event.kind === "run.resumed");
	assert.equal(resumed.length, 3);
	assert.equal(resumed[0]?.kind === "run.resumed" && resumed[0].reran, true);
	assert.equal(resumed[1]?.kind === "run.resumed" && resumed[1].reran, true);
	assert.equal(resumed[2]?.kind === "run.resumed" && resumed[2].reran, false);
	assert.equal(
		target.events.some(
			(event) =>
				event.kind === "run.resumed" &&
				event.reran &&
				event.runId === pairs[2]?.runId,
		),
		false,
	);
});

test("a recovery card lists at most eight runs", async (t) => {
	const target = createTarget();
	const machineId = newId.machine();
	const humanId = newId.member();
	await target.append([{ kind: "member.joined", member: owner(humanId) }]);
	const agents = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((index) => ({
		id: newId.member(),
		handle: Handle.parse(`a${index}`),
	}));
	await target.append(
		agents.map((agent) => ({
			kind: "member.joined" as const,
			member: {
				id: agent.id,
				kind: "agent" as const,
				handle: agent.handle,
				displayName: agent.handle,
				agent: {
					runner: "claude-code" as const,
					model: "claude-haiku-5-5" as const,
					host: { kind: "machine" as const, machineId, machineName: "laptop" },
					permissions: defaultClaudePermissions,
				},
			},
		})),
	);
	const queued = [];
	for (const agent of agents) {
		const messageId = newId.message();
		const runId = newId.run();
		await target.append([
			{
				kind: "message.posted",
				message: {
					id: messageId,
					authorId: humanId,
					body: `@${agent.handle} go`,
					mentions: [agent.id],
				},
			},
			{
				kind: "run.queued",
				run: { id: runId, agentId: agent.id, triggerMessageId: messageId },
			},
		]);
		queued.push({ id: runId, agentId: agent.id, triggerMessageId: messageId });
	}
	const scheduler = createRunScheduler({
		runners: {
			"claude-code": () => Promise.reject(new Error("runs on the machine")),
		},
		machines: {
			dispatch: () => Promise.reject(new MachineDisconnectedError("laptop")),
		},
		log,
	});
	t.after(() => scheduler.shutdown());
	for (const run of queued) scheduler.enqueue(target, run);
	await until(
		() =>
			target.events.filter((event) => event.kind === "recovery.failed").length >
			0,
	);
	await delay(30);
	const cards = target.events.filter(
		(event) => event.kind === "recovery.failed",
	);
	assert.equal(cards.length, 2);
	const sizes = cards.flatMap((card) =>
		card.kind === "recovery.failed" ? [card.runIds.length] : [],
	);
	assert.deepEqual(
		sizes.sort((left, right) => left - right),
		[1, 8],
	);
	const listed = cards.flatMap((card) =>
		card.kind === "recovery.failed" ? card.runIds : [],
	);
	assert.equal(new Set(listed).size, 9);
});
