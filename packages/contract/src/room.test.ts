import assert from "node:assert/strict";
import { test } from "node:test";
import { type EventBody, Handle, type TimelineEvent } from "./events.ts";
import { newId } from "./ids.ts";
import { defaultClaudePermissions } from "./permissions.ts";
import { emptyRoom, type RoomState, reduceRoom, runsReadBy } from "./room.ts";

const deliveryId = newId.delivery();
const owner = {
	id: newId.member(),
	kind: "human",
	handle: Handle.parse("ana"),
	displayName: "Ana",
	userId: newId.user(),
	role: "owner",
} as const;
const agent = {
	id: newId.member(),
	kind: "agent",
	handle: Handle.parse("claude"),
	displayName: "Claude",
	agent: {
		runner: "claude-code",
		model: "claude-haiku-5-5",
		host: { kind: "server" },
		permissions: defaultClaudePermissions,
	},
} as const;
const triggerId = newId.message();
const runId = newId.run();

const timeline = (bodies: EventBody[]): TimelineEvent[] =>
	bodies.map((body, index) => ({
		deliveryId,
		seq: index + 1,
		at: new Date(Date.UTC(2026, 10, 24, 0, 0, index)).toISOString(),
		...body,
	}));

const fold = (events: TimelineEvent[], from: RoomState = emptyRoom) =>
	events.reduce(reduceRoom, from);

const conversation = timeline([
	{ kind: "member.joined", member: owner },
	{ kind: "member.joined", member: agent },
	{
		kind: "message.posted",
		message: {
			id: triggerId,
			authorId: owner.id,
			body: "@claude go",
			mentions: [agent.id],
		},
	},
	{
		kind: "run.queued",
		run: { id: runId, agentId: agent.id, triggerMessageId: triggerId },
	},
	{ kind: "run.started", runId },
	{ kind: "run.progress", runId, step: { kind: "note", text: "looking" } },
	{
		kind: "run.finished",
		runId,
		outcome: { kind: "cancelled" },
	},
]);

test("folds members, messages, and runs into one ordered stream", () => {
	const state = fold(conversation);

	assert.equal(state.lastSeq, 7);
	assert.deepEqual(
		state.members.map((member) => member.handle),
		["ana", "claude"],
	);
	assert.deepEqual(
		state.items.map((item) => [item.kind, item.seq]),
		[
			["joined", 1],
			["joined", 2],
			["message", 3],
			["run", 4],
		],
	);
	assert.deepEqual(state.runs.get(runId), {
		id: runId,
		agentId: agent.id,
		triggerMessageId: triggerId,
		queuedAt: conversation[3]?.at,
		steps: [{ kind: "note", text: "looking" }],
		nextBatch: 0,
		status: {
			kind: "finished",
			startedAt: conversation[4]?.at,
			finishedAt: conversation[6]?.at,
			outcome: { kind: "cancelled" },
		},
	});
});

test("a run cancelled before it started has no start time", () => {
	const withoutStart = conversation.filter(
		(event) => event.kind !== "run.started" && event.kind !== "run.progress",
	);
	const state = fold(withoutStart);

	assert.deepEqual(state.runs.get(runId)?.status, {
		kind: "finished",
		startedAt: null,
		finishedAt: conversation[6]?.at,
		outcome: { kind: "cancelled" },
	});
});

test("an event at or below the last seq leaves the state unchanged", () => {
	const state = fold(conversation);

	assert.equal(fold(conversation, state), state);
	assert.equal(fold(conversation.slice(2, 4), state), state);
});

test("a field patch updates the agreement and adds no timeline row", () => {
	const state = fold(conversation);
	const patched = fold(
		[
			{
				deliveryId,
				seq: 8,
				at: "2026-11-24T00:00:08.000Z",
				kind: "context.patched",
				authorId: owner.id,
				patches: [
					{
						op: "set",
						field: "focus",
						value: "周五中午前，发布付费功能的内测版",
					},
					{ op: "append", field: "constraints", value: "不能动正式环境" },
				],
			},
		],
		state,
	);

	assert.equal(patched.lastSeq, 8);
	assert.equal(patched.items.length, state.items.length);
	assert.equal(patched.context.focus, "周五中午前，发布付费功能的内测版");
	assert.deepEqual(patched.context.constraints, ["不能动正式环境"]);
	assert.equal(patched.context.goal, "");
});

test("folding a prefix then the rest equals folding everything once", () => {
	const prefix = fold(conversation.slice(0, 4));

	assert.deepEqual(fold(conversation, prefix), fold(conversation));
});

test("a run reads other agents that were still going when it started", () => {
	const other = {
		...agent,
		id: newId.member(),
		handle: Handle.parse("alice"),
		displayName: "Alice",
	};
	const otherRun = newId.run();
	const asker = newId.run();
	const state = fold(
		timeline([
			{ kind: "member.joined", member: owner },
			{ kind: "member.joined", member: agent },
			{ kind: "member.joined", member: other },
			{
				kind: "message.posted",
				message: {
					id: triggerId,
					authorId: owner.id,
					body: "@claude go",
					mentions: [agent.id],
				},
			},
			{
				kind: "run.queued",
				run: {
					id: otherRun,
					agentId: other.id,
					triggerMessageId: triggerId,
				},
			},
			{ kind: "run.started", runId: otherRun },
			{
				kind: "run.progress",
				runId: otherRun,
				step: { kind: "note", text: "still working" },
			},
			{
				kind: "run.queued",
				run: { id: asker, agentId: agent.id, triggerMessageId: triggerId },
			},
			{ kind: "run.started", runId: asker },
		]),
	);
	const started = state.runs.get(asker);
	assert.ok(started);
	assert.deepEqual(
		runsReadBy(state, started).map((run) => run.id),
		[otherRun],
	);

	const finished = fold(
		[
			{
				deliveryId,
				seq: state.lastSeq + 1,
				at: "2026-11-24T00:00:20.000Z",
				kind: "run.finished",
				runId: otherRun,
				outcome: { kind: "cancelled" },
			},
		],
		state,
	);
	const askerAfter = finished.runs.get(asker);
	assert.ok(askerAfter);
	assert.deepEqual(
		runsReadBy(finished, askerAfter).map((run) => run.id),
		[otherRun],
	);

	const doneBefore = fold(
		timeline([
			{ kind: "member.joined", member: owner },
			{ kind: "member.joined", member: other },
			{ kind: "member.joined", member: agent },
			{
				kind: "message.posted",
				message: {
					id: triggerId,
					authorId: owner.id,
					body: "@claude go",
					mentions: [agent.id],
				},
			},
			{
				kind: "run.queued",
				run: {
					id: otherRun,
					agentId: other.id,
					triggerMessageId: triggerId,
				},
			},
			{ kind: "run.started", runId: otherRun },
			{
				kind: "run.finished",
				runId: otherRun,
				outcome: { kind: "cancelled" },
			},
			{
				kind: "run.queued",
				run: { id: asker, agentId: agent.id, triggerMessageId: triggerId },
			},
			{ kind: "run.started", runId: asker },
		]),
	);
	const late = doneBefore.runs.get(asker);
	assert.ok(late);
	assert.deepEqual(runsReadBy(doneBefore, late), []);
});
