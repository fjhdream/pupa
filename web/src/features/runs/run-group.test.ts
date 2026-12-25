import assert from "node:assert/strict";
import { test } from "node:test";
import {
	Handle,
	type RunOutcome,
	type RunStep,
} from "@pupa/contract/events.ts";
import { newId } from "@pupa/contract/ids.ts";
import {
	followUpRun,
	type Run,
	type RunStatus,
	reduceRoom,
} from "@pupa/contract/room.ts";
import { applyLanguage } from "../../i18n.ts";
import {
	conclusionPlacement,
	feedEntries,
	groupAppearance,
	groupExpanded,
	groupHasFailedSteps,
	groupIsActive,
	groupSummary,
	memberHandleKey,
	moreStepsLabel,
	retryAttempt,
	runClockKey,
	runConclusion,
	runState,
	stepsToShow,
	stopLabel,
	watchCopy,
	watchLines,
	watchLinesByAsker,
} from "./run-group.ts";

import {
	at,
	claude,
	deliveryId,
	fold,
	owner,
	reviewer,
	scribe,
} from "./run-test-helpers.ts";

const failedTool: RunStep[] = [
	{ kind: "tool", callId: "bash", tool: "Bash", summary: "pnpm test" },
	{ kind: "tool-result", callId: "bash", ok: false },
];

const finished = (outcome: RunOutcome): RunStatus => ({
	kind: "finished",
	startedAt: at(1),
	finishedAt: at(40),
	outcome,
});

const bare = (status: RunStatus, steps: readonly RunStep[] = []): Run => ({
	id: newId.run(),
	agentId: newId.member(),
	triggerMessageId: newId.message(),
	queuedAt: at(0),
	steps,
	nextBatch: 0,
	status,
});

const succeeded = (steps: readonly RunStep[] = []): Run =>
	bare(finished({ kind: "succeeded", replyMessageId: newId.message() }), steps);

test("groups every run of one message under that message, one row per agent", () => {
	const triggerId = newId.message();
	const claudeRun = newId.run();
	const reviewerRun = newId.run();
	const scribeRun = newId.run();
	const claudeReply = newId.message();
	const reviewerReply = newId.message();
	const state = fold([
		{ kind: "member.joined", member: owner },
		{ kind: "member.joined", member: claude },
		{ kind: "member.joined", member: reviewer },
		{ kind: "member.joined", member: scribe },
		{
			kind: "message.posted",
			message: {
				id: triggerId,
				authorId: owner.id,
				body: "@claude @reviewer @scribe 各自改登录页",
				mentions: [claude.id, reviewer.id, scribe.id],
			},
		},
		{
			kind: "run.queued",
			run: { id: claudeRun, agentId: claude.id, triggerMessageId: triggerId },
		},
		{
			kind: "run.queued",
			run: {
				id: reviewerRun,
				agentId: reviewer.id,
				triggerMessageId: triggerId,
			},
		},
		{
			kind: "run.queued",
			run: { id: scribeRun, agentId: scribe.id, triggerMessageId: triggerId },
		},
		{ kind: "run.started", runId: claudeRun },
		{
			kind: "message.posted",
			message: {
				id: claudeReply,
				authorId: claude.id,
				body: "空密码改成了「请输入密码后再登录」。",
				mentions: [],
			},
		},
		{
			kind: "run.finished",
			runId: claudeRun,
			outcome: { kind: "succeeded", replyMessageId: claudeReply },
		},
		{
			kind: "message.posted",
			message: {
				id: reviewerReply,
				authorId: reviewer.id,
				body: "文案改完了。",
				mentions: [],
			},
		},
		{
			kind: "run.finished",
			runId: reviewerRun,
			outcome: { kind: "succeeded", replyMessageId: reviewerReply },
		},
		{
			kind: "run.finished",
			runId: scribeRun,
			outcome: { kind: "cancelled" },
		},
	]);

	const entries = feedEntries(state.items, state.runs);
	const groups = entries.filter((entry) => entry.kind === "group");
	assert.equal(groups.length, 1);
	const group = groups[0];
	assert.ok(group?.kind === "group");
	assert.equal(group.messageId, triggerId);
	assert.deepEqual(
		group.runs.map((row) => row.run.id),
		[claudeRun, reviewerRun, scribeRun],
	);
	assert.equal(
		group.runs[0]?.reply?.message.body,
		"空密码改成了「请输入密码后再登录」。",
	);
	assert.equal(group.runs[1]?.reply?.message.body, "文案改完了。");
	assert.equal(group.runs[2]?.reply, null);
	assert.deepEqual(
		entries.flatMap((entry) =>
			entry.kind === "message" ? [entry.message.body] : [],
		),
		["@claude @reviewer @scribe 各自改登录页"],
	);
	assert.deepEqual(
		entries.map((entry) => entry.kind),
		["joined", "joined", "joined", "joined", "message", "group"],
	);
});

test("a second message is its own group, and the note after a group is not a continuation", () => {
	const firstId = newId.message();
	const noteId = newId.message();
	const secondId = newId.message();
	const firstRun = newId.run();
	const secondRun = newId.run();
	const state = fold([
		{ kind: "member.joined", member: owner },
		{ kind: "member.joined", member: claude },
		{
			kind: "message.posted",
			message: {
				id: firstId,
				authorId: owner.id,
				body: "@claude 第一件",
				mentions: [claude.id],
			},
		},
		{
			kind: "run.queued",
			run: { id: firstRun, agentId: claude.id, triggerMessageId: firstId },
		},
		{
			kind: "message.posted",
			message: {
				id: noteId,
				authorId: owner.id,
				body: "我再补一句",
				mentions: [],
			},
		},
		{
			kind: "message.posted",
			message: {
				id: secondId,
				authorId: owner.id,
				body: "@claude 第二件",
				mentions: [claude.id],
			},
		},
		{
			kind: "run.queued",
			run: { id: secondRun, agentId: claude.id, triggerMessageId: secondId },
		},
	]);

	const entries = feedEntries(state.items, state.runs);
	const note = entries.find(
		(entry) => entry.kind === "message" && entry.message.id === noteId,
	);
	const second = entries.find(
		(entry) => entry.kind === "message" && entry.message.id === secondId,
	);
	assert.ok(note?.kind === "message");
	assert.equal(note.continued, false);
	assert.ok(second?.kind === "message");
	assert.equal(second.continued, true);
	assert.deepEqual(
		entries.flatMap((entry) =>
			entry.kind === "group" ? [entry.runs.map((row) => row.run.id)] : [],
		),
		[[firstRun], [secondRun]],
	);
});

test("a message that mentions nobody stays a message", () => {
	const state = fold([
		{ kind: "member.joined", member: owner },
		{
			kind: "message.posted",
			message: {
				id: newId.message(),
				authorId: owner.id,
				body: "只是说一声",
				mentions: [],
			},
		},
	]);
	assert.deepEqual(
		feedEntries(state.items, state.runs).map((entry) => entry.kind),
		["joined", "message"],
	);
});

test("a settled run concludes with its reply or its failure, above the summary", () => {
	const reply = {
		kind: "message" as const,
		seq: 3,
		at: at(2),
		message: {
			id: newId.message(),
			authorId: claude.id,
			body: "工作目录不对。请改成这个交付的目录后再 @ 我一次。",
			mentions: [],
		},
	};
	const succeededWithReply = {
		run: succeeded(failedTool),
		reply,
	};
	assert.deepEqual(runConclusion(succeededWithReply), {
		kind: "reply",
		message: reply,
	});

	const failed = {
		run: bare(
			finished({
				kind: "failed",
				failure: {
					reason: "agent",
					detail: "当前目录不是这个交付的工作目录。",
				},
			}),
		),
		reply: null,
	};
	assert.deepEqual(runConclusion(failed), {
		kind: "failure",
		failure: {
			reason: "agent",
			detail: "当前目录不是这个交付的工作目录。",
		},
	});
	assert.equal(
		runConclusion({
			run: bare(finished({ kind: "cancelled" })),
			reply: null,
		}),
		null,
	);
	assert.equal(
		runConclusion({
			run: bare({ kind: "running", startedAt: at(1) }),
			reply: null,
		}),
		null,
	);
	assert.equal(conclusionPlacement(true), "in-row");
	assert.equal(conclusionPlacement(false), "before-summary");
});

test("a live or mixed group stays expanded and a finished group collapses", () => {
	const running = bare({ kind: "running", startedAt: at(1) });
	const queued = bare({ kind: "queued" });
	const failed = bare(
		finished({
			kind: "failed",
			failure: { reason: "machine-disconnected", machineName: "工作室" },
		}),
	);
	const cancelled = bare(finished({ kind: "cancelled" }));
	const mixed = [running, succeeded(), failed];
	const done = [succeeded(), succeeded(failedTool), succeeded()];

	assert.equal(groupIsActive(mixed), true);
	assert.equal(groupIsActive([queued, running]), true);
	assert.equal(
		groupIsActive([
			bare({
				kind: "waiting",
				startedAt: at(1),
				since: at(1),
				deadline: at(2),
			}),
		]),
		true,
	);
	assert.equal(
		groupIsActive([
			bare({ kind: "recovering", startedAt: at(1), since: at(2) }),
		]),
		true,
	);
	assert.equal(groupIsActive(done), false);
	assert.equal(groupIsActive([failed, cancelled, succeeded()]), false);

	assert.equal(groupExpanded(true, false, null), true);
	assert.equal(groupExpanded(false, false, null), false);
	assert.equal(groupExpanded(false, false, true), true);
	assert.equal(groupExpanded(true, false, false), false);
});

test("已恢复 stays until the next step", () => {
	const runId = newId.run();
	const agentId = newId.member();
	const messageId = newId.message();
	const room = fold([
		{
			kind: "run.queued",
			run: { id: runId, agentId, triggerMessageId: messageId },
		},
		{ kind: "run.started", runId },
		{ kind: "run.resumed", runId, interruptedMs: 4_000, reran: false },
	]);
	const resumed = room.runs.get(runId);
	assert.ok(resumed);
	assert.equal(runState(resumed.status), "resumed");
	const note = resumed.steps.at(-1);
	assert.equal(note?.kind, "note");
	if (note?.kind === "note") assert.match(note.text, /已恢复/);
	const stepped = reduceRoom(room, {
		deliveryId,
		seq: 4,
		at: at(5),
		kind: "run.progress",
		runId,
		step: { kind: "note", text: "继续" },
	});
	const next = stepped.runs.get(runId);
	assert.ok(next);
	assert.equal(runState(next.status), "running");
});

test("summarizes a mixed group by who is still going and who failed", () => {
	const summary = groupSummary([
		bare({ kind: "running", startedAt: at(1) }),
		succeeded([{ kind: "note", text: "还在写" }]),
		bare(
			finished({
				kind: "failed",
				failure: { reason: "machine-disconnected", machineName: "工作室" },
			}),
		),
	]);
	assert.equal(summary, "3 个 Agent · 1 个还在进行 · 1 失败");
	assert.deepEqual(
		groupAppearance([bare({ kind: "running", startedAt: at(1) }), succeeded()])
			.icon,
		"running",
	);
});

test("summarizes a finished group with completions, stops, and failed steps", () => {
	assert.equal(
		groupSummary([succeeded(), succeeded(failedTool), succeeded()]),
		"3 个 Agent · 3 完成 · 1 步 · 1 步失败",
	);
	assert.equal(
		groupSummary([
			succeeded(),
			bare(finished({ kind: "cancelled" })),
			bare(
				finished({
					kind: "failed",
					failure: { reason: "no-reply" },
				}),
			),
		]),
		"3 个 Agent · 1 完成 · 1 失败 · 1 已停止",
	);
	assert.equal(
		groupSummary([bare({ kind: "queued" }), bare({ kind: "queued" })]),
		"2 个 Agent · 2 个排队中",
	);
	assert.deepEqual(groupAppearance([bare(finished({ kind: "cancelled" }))]), {
		state: "cancelled",
		icon: "cancelled",
	});
	assert.equal(
		groupAppearance([bare({ kind: "queued" }), bare({ kind: "queued" })]).icon,
		"queued",
	);
});

test("a settled succeeded run counts its paired steps", () => {
	assert.equal(
		groupSummary([
			succeeded([
				{ kind: "note", text: "先看登录页" },
				{ kind: "note", text: "空密码改成了提示" },
			]),
		]),
		"1 个 Agent · 1 完成 · 2 步",
	);
});

test("both summaries reflect the steps of the current run snapshot", () => {
	const run = succeeded(failedTool.slice(0, 1));
	assert.equal(groupHasFailedSteps([run]), false);
	assert.equal(groupSummary([run], true), "已完成 · 1 步");
	const updated = { ...run, steps: failedTool };
	assert.equal(groupHasFailedSteps([updated]), true);
	assert.equal(
		groupSummary([updated]),
		"1 个 Agent · 1 完成 · 1 步 · 1 步失败",
	);
	assert.equal(groupSummary([updated], true), "已完成 · 1 步 · 1 步失败");
	assert.equal(groupHasFailedSteps([run]), false);
});

test("a settled group with a failed step stays open until the reader closes it", () => {
	assert.equal(groupExpanded(false, true, null), true);
	assert.equal(groupExpanded(false, true, false), false);
	assert.equal(
		groupHasFailedSteps([succeeded(), succeeded(failedTool), succeeded()]),
		true,
	);
	assert.equal(groupHasFailedSteps([succeeded(), succeeded()]), false);
});

test("a running row keeps the latest steps and a finished row hides them until expanded", () => {
	const steps = [1, 2, 3, 4];
	assert.deepEqual(stepsToShow(steps, "running", false), [2, 3, 4]);
	assert.deepEqual(stepsToShow(steps, "running", true), steps);
	assert.deepEqual(stepsToShow([1, 2], "waiting", false), [1, 2]);
	assert.deepEqual(stepsToShow(steps, "succeeded", false), []);
	assert.deepEqual(stepsToShow(steps, "succeeded", true), steps);
	assert.deepEqual(stepsToShow(steps, "failed", false), []);
	assert.deepEqual(stepsToShow(steps, "queued", false), []);
	assert.equal(moreStepsLabel(false, 4), "显示全部 4 步");
	assert.equal(moreStepsLabel(true, 4), "只看最新几步");
});

test("the stop control reads 正在停止… once stopping has started", () => {
	assert.equal(stopLabel(false), "停止");
	assert.equal(stopLabel(true), "正在停止…");
});

test("a run names the agent whose stored steps it read", () => {
	const alice = {
		...claude,
		id: newId.member(),
		handle: Handle.parse("alice"),
		displayName: "Alice",
	};
	const triggerId = newId.message();
	const aliceRun = newId.run();
	const claudeRun = newId.run();
	const running = fold([
		{ kind: "member.joined", member: owner },
		{ kind: "member.joined", member: claude },
		{ kind: "member.joined", member: alice },
		{
			kind: "message.posted",
			message: {
				id: triggerId,
				authorId: owner.id,
				body: "@claude 看看",
				mentions: [claude.id],
			},
		},
		{
			kind: "run.queued",
			run: { id: aliceRun, agentId: alice.id, triggerMessageId: triggerId },
		},
		{ kind: "run.started", runId: aliceRun },
		{
			kind: "run.queued",
			run: { id: claudeRun, agentId: claude.id, triggerMessageId: triggerId },
		},
		{ kind: "run.started", runId: claudeRun },
	]);
	const asker = running.runs.get(claudeRun);
	assert.ok(asker);
	const lines = watchLines(
		running.runs,
		asker,
		(id) =>
			[owner, claude, alice].find((member) => member.id === id)?.handle ??
			"unknown",
	);
	assert.deepEqual(lines, [
		{ runId: aliceRun, handle: "alice", reading: true },
	]);
	const reading = lines[0];
	assert.ok(reading);
	assert.deepEqual(watchCopy(reading), {
		label: "在看 @alice",
		title: "读取 @alice 进行中的步骤，不打断它",
	});

	const done = reduceRoom(running, {
		deliveryId,
		seq: running.lastSeq + 1,
		at: at(80),
		kind: "run.finished",
		runId: aliceRun,
		outcome: { kind: "cancelled" },
	});
	const askerAfter = done.runs.get(claudeRun);
	assert.ok(askerAfter);
	const after = watchLines(done.runs, askerAfter, () => "alice");
	const ended = after[0];
	assert.ok(ended);
	assert.equal(ended.reading, false);
	assert.deepEqual(watchCopy(ended), {
		label: "@alice 的这次运行已经结束，读到的是结束前记下的步骤。",
		title: null,
	});
	const aliceAsker = running.runs.get(aliceRun);
	assert.ok(aliceAsker);
	assert.deepEqual(
		watchLines(running.runs, aliceAsker, () => "claude"),
		[],
	);

	const stepped = reduceRoom(running, {
		deliveryId,
		seq: running.lastSeq + 1,
		at: at(40),
		kind: "run.progress",
		runId: aliceRun,
		step: { kind: "note", text: "still writing" },
	});
	assert.equal(runClockKey(running.runs), runClockKey(stepped.runs));
	const handleOf = () => "alice";
	assert.deepEqual(
		watchLinesByAsker(running.runs, handleOf).get(claudeRun),
		watchLines(running.runs, asker, handleOf),
	);
	assert.notEqual(runClockKey(running.runs), runClockKey(done.runs));
});

test("a newly queued run changes the clock key and a new member changes the handle key", () => {
	const triggerId = newId.message();
	const first = newId.run();
	const state = fold([
		{ kind: "member.joined", member: owner },
		{ kind: "member.joined", member: claude },
		{
			kind: "message.posted",
			message: {
				id: triggerId,
				authorId: owner.id,
				body: "@claude",
				mentions: [claude.id],
			},
		},
		{
			kind: "run.queued",
			run: { id: first, agentId: claude.id, triggerMessageId: triggerId },
		},
	]);
	const queued = reduceRoom(state, {
		deliveryId,
		seq: state.lastSeq + 1,
		at: at(90),
		kind: "run.queued",
		run: {
			id: newId.run(),
			agentId: claude.id,
			triggerMessageId: triggerId,
		},
	});
	assert.notEqual(runClockKey(state.runs), runClockKey(queued.runs));

	const extra = {
		...claude,
		id: newId.member(),
		handle: Handle.parse("reviewer"),
	};
	assert.notEqual(
		memberHandleKey([owner, claude]),
		memberHandleKey([owner, claude, extra]),
	);
});

test("one retry updates that agent's result without hiding its original failure", () => {
	const agentId = newId.member();
	const triggerMessageId = newId.message();
	const failed = bare(
		finished({
			kind: "failed",
			failure: { reason: "agent", detail: "第一次没写成。" },
		}),
	);
	failed.agentId = agentId;
	failed.triggerMessageId = triggerMessageId;
	const again = succeeded();
	again.agentId = agentId;
	again.triggerMessageId = triggerMessageId;
	assert.equal(followUpRun([failed, again], failed), again);
	assert.equal(followUpRun([failed], failed), undefined);
	const failedAgain = { ...failed, id: newId.run() };
	assert.equal(retryAttempt([failed], failed), failed.id);
	assert.equal(retryAttempt([failed, again], failed), null);
	assert.equal(
		retryAttempt(
			[failed, failedAgain, { ...again, agentId: newId.member() }],
			failed,
		),
		failedAgain.id,
	);
	const queued = { ...again, status: { kind: "queued" as const } };
	assert.equal(groupSummary([failed, queued]), "1 个 Agent · 第 2 次排队中");
	assert.equal(groupSummary([failed, again]), "1 个 Agent · 第 2 次完成");
	assert.equal(groupAppearance([failed, again]).state, "succeeded");
	const overlap = [queued, { ...again, id: newId.run() }];
	assert.equal(groupAppearance(overlap).state, "queued");
	assert.equal(groupSummary(overlap), "1 个 Agent · 共 2 次运行 · 1 个排队中");
	assert.equal(
		groupSummary([failed, queued, { ...queued, agentId: newId.member() }]),
		"2 个 Agent · 共 3 次运行 · 2 个排队中",
	);
	const entries = feedEntries(
		[
			{
				kind: "message",
				at: at(1),
				seq: 1,
				message: {
					id: triggerMessageId,
					authorId: owner.id,
					body: "@claude 甲",
					mentions: [agentId],
				},
			},
			{ kind: "run", runId: failed.id, at: at(2), seq: 2 },
			{
				kind: "recovery",
				seq: 3,
				at: at(3),
				cause: "timeout",
				runIds: [failed.id],
				machineId: newId.machine(),
				machineName: "测试机",
			},
			{ kind: "run", runId: queued.id, at: at(4), seq: 4 },
		],
		new Map([
			[failed.id, failed],
			[queued.id, queued],
		]),
	);
	const card = entries.find((entry) => entry.kind === "recovery");
	assert.equal(card?.requests[0]?.source?.message.body, "@claude 甲");
	assert.equal(card?.requests[0]?.followUp, queued);
	const group = entries.find((entry) => entry.kind === "group");
	assert.deepEqual(
		group?.runs.map((row) => row.run),
		[failed, queued],
	);
	const otherAsk = bare(
		finished({
			kind: "failed",
			failure: { reason: "agent", detail: "另一次。" },
		}),
	);
	otherAsk.agentId = agentId;
	assert.equal(followUpRun([failed, again], otherAsk), undefined);
});

test("artifact.published emits a timeline artifact entry and breaks message continuation", () => {
	const firstId = newId.message();
	const secondId = newId.message();
	const artifactId = newId.artifact();
	const state = fold([
		{ kind: "member.joined", member: owner },
		{
			kind: "message.posted",
			message: {
				id: firstId,
				authorId: owner.id,
				body: "先发个说明",
				mentions: [],
			},
		},
		{
			kind: "artifact.published",
			artifact: {
				id: artifactId,
				lineageKey: "Q3汇报.pptx",
				name: "Q3汇报.pptx",
				version: 1,
				parentArtifactId: null,
				source: {
					kind: "file",
					mediaType:
						"application/vnd.openxmlformats-officedocument.presentationml.presentation",
					bytes: 4096,
					sha256: "a".repeat(64),
				},
				createdBy: owner.id,
				runId: null,
				workspaceId: null,
				summary: "初稿",
			},
		},
		{
			kind: "message.posted",
			message: {
				id: secondId,
				authorId: owner.id,
				body: "请查收上面的 PPT",
				mentions: [],
			},
		},
	]);
	const entries = feedEntries(state.items, state.runs);
	assert.deepEqual(
		entries.map((entry) => entry.kind),
		["joined", "message", "artifact", "message"],
	);
	const artifactEntry = entries[2];
	assert.ok(artifactEntry?.kind === "artifact");
	assert.equal(artifactEntry.artifactId, artifactId);
	const followMessage = entries[3];
	assert.ok(followMessage?.kind === "message");
	assert.equal(followMessage.continued, false);
});

test("switching languages keeps retry attempts distinct from agents", (t) => {
	t.after(() => applyLanguage("zh-CN", []));
	const first = succeeded(failedTool);
	const retry = { ...bare({ kind: "queued" }), agentId: first.agentId };
	applyLanguage("en", []);
	assert.equal(
		groupSummary([first]),
		"1 agent · 1 completed · 1 step · 1 step failed",
	);
	assert.equal(groupSummary([first, retry]), "1 agent · Attempt 2 · Queued");
	assert.equal(
		groupSummary([first, succeeded()]),
		"2 agents · 2 completed · 1 step · 1 step failed",
	);
	applyLanguage("zh-CN", []);
	assert.equal(groupSummary([first, retry]), "1 个 Agent · 第 2 次排队中");
});

test("waiting for a connection is distinct from queued work", () => {
	assert.equal(
		groupSummary([
			bare({ kind: "waiting", startedAt: null, since: at(2), deadline: at(9) }),
			bare({ kind: "queued" }),
		]),
		"2 个 Agent · 1 个等待连接 · 1 个排队中",
	);
});

test("restart markers survive later steps and keep reused tool ids separate", () => {
	const runId = newId.run();
	const tool = {
		kind: "tool" as const,
		callId: "same",
		tool: "Bash",
		summary: "ls",
	};
	const state = fold([
		{
			kind: "run.queued",
			run: { id: runId, agentId: claude.id, triggerMessageId: newId.message() },
		},
		{ kind: "run.started", runId },
		{ kind: "run.progress", runId, step: tool },
		{ kind: "run.resumed", runId, interruptedMs: 3000, reran: true },
		{ kind: "run.progress", runId, step: tool },
		{
			kind: "run.progress",
			runId,
			step: { kind: "tool-result", callId: "same", ok: false },
		},
		{ kind: "run.resumed", runId, interruptedMs: 1000, reran: false },
		{
			kind: "run.finished",
			runId,
			outcome: { kind: "succeeded", replyMessageId: newId.message() },
		},
	]);
	const run = state.runs.get(runId);
	assert.ok(run);
	assert.deepEqual(run.restartSteps, [1]);
	assert.match(groupSummary([run]), /1 步失败/);
});
