import assert from "node:assert/strict";
import { test } from "node:test";
import { type EventBody, Handle, type Member } from "../shared/events.ts";
import { type MemberId, newId } from "../shared/ids.ts";
import { emptyRoom, type RoomState, reduceRoom } from "../shared/room.ts";
import {
	abandonUnfinishedRuns,
	addAgent,
	finishRun,
	postMessage,
} from "./decisions.ts";

const deliveryId = newId.delivery();

const apply = (state: RoomState, events: EventBody[]): RoomState =>
	events.reduce(
		(current, body) =>
			reduceRoom(current, {
				deliveryId,
				seq: current.lastSeq + 1,
				at: new Date().toISOString(),
				...body,
			}),
		state,
	);

const queuedRunIds = (events: EventBody[]) =>
	events.flatMap((event) =>
		event.kind === "run.queued" ? [event.run.id] : [],
	);

const human = (handle: string): Member => ({
	id: newId.member(),
	kind: "human",
	handle: Handle.parse(handle),
	displayName: handle,
});

const ana = human("ana");
const room = apply(emptyRoom, [{ kind: "member.joined", member: ana }]);

const join = (state: RoomState, handle: string) => {
	const decision = addAgent(state, {
		handle: Handle.parse(handle),
		displayName: handle,
		agent: { runner: "claude-code", model: "claude-haiku-5-5" },
	});
	assert.ok(decision.ok);
	return { state: apply(state, decision.events), id: decision.id };
};

const post = (state: RoomState, authorId: MemberId, body: string) => {
	const decision = postMessage(state, { authorId, body });
	assert.ok(decision.ok);
	return { state: apply(state, decision.events), decision };
};

test("adding an agent emits its member.joined", () => {
	const decision = addAgent(room, {
		handle: Handle.parse("claude"),
		displayName: "Claude",
		agent: { runner: "claude-code", model: "claude-haiku-5-5" },
	});

	assert.ok(decision.ok);
	assert.deepEqual(decision.events, [
		{
			kind: "member.joined",
			member: {
				id: decision.id,
				kind: "agent",
				handle: "claude",
				displayName: "Claude",
				agent: { runner: "claude-code", model: "claude-haiku-5-5" },
			},
		},
	]);
});

test("adding an agent with a handle already in the room is rejected", () => {
	const { state } = join(room, "claude");

	for (const handle of ["claude", "ana"]) {
		assert.deepEqual(
			addAgent(state, {
				handle: Handle.parse(handle),
				displayName: "Someone",
				agent: { runner: "claude-code", model: "claude-opus-5-5" },
			}),
			{ ok: false, rejection: "handle_taken" },
		);
	}
});

test("a message queues one run per distinct mentioned agent", () => {
	const claude = join(room, "claude");
	const codex = join(claude.state, "codex");

	const decision = postMessage(codex.state, {
		authorId: ana.id,
		body: "@codex and @claude, then @claude again, cc @ana",
	});

	assert.ok(decision.ok);
	assert.deepEqual(decision.events[0], {
		kind: "message.posted",
		message: {
			id: decision.id,
			authorId: ana.id,
			body: "@codex and @claude, then @claude again, cc @ana",
			mentions: [codex.id, claude.id, ana.id],
		},
	});
	assert.deepEqual(
		decision.events
			.slice(1)
			.map((event) =>
				event.kind === "run.queued"
					? [event.run.agentId, event.run.triggerMessageId]
					: event.kind,
			),
		[
			[codex.id, decision.id],
			[claude.id, decision.id],
		],
	);
});

test("a message without agent mentions queues no run", () => {
	const { state } = join(room, "claude");

	const { decision } = post(state, ana.id, "notes for @ana only");

	assert.deepEqual(
		decision.events.map((event) => event.kind),
		["message.posted"],
	);
});

test("a handle quoted as code queues no run", () => {
	const { state } = join(room, "claude");

	const decision = postMessage(state, {
		authorId: ana.id,
		body: "type `@claude` to assign work",
	});

	assert.ok(decision.ok);
	assert.deepEqual(queuedRunIds(decision.events), []);
});

test("only a human member can post", () => {
	const claude = join(room, "claude");

	for (const authorId of [claude.id, newId.member()]) {
		assert.deepEqual(postMessage(claude.state, { authorId, body: "hi" }), {
			ok: false,
			rejection: "author_not_human_member",
		});
	}
});

const queuedRun = () => {
	const claude = join(room, "claude");
	const { state, decision } = post(claude.state, ana.id, "@claude go");
	const [runId] = queuedRunIds(decision.events);
	const run = runId && state.runs.get(runId);
	assert.ok(run);
	return { state, run, agentId: claude.id };
};

test("a reply posts the agent's message and points the outcome at it", () => {
	const { state, run, agentId } = queuedRun();

	const events = finishRun(state, run, {
		kind: "replied",
		reply: "  Done, @ana. @claude wrote it.\n",
	});

	assert.equal(events.length, 2);
	const [posted, finished] = events;
	assert.ok(posted?.kind === "message.posted");
	assert.deepEqual(posted.message, {
		id: posted.message.id,
		authorId: agentId,
		body: "Done, @ana. @claude wrote it.",
		mentions: [ana.id, agentId],
	});
	assert.deepEqual(finished, {
		kind: "run.finished",
		runId: run.id,
		outcome: { kind: "succeeded", replyMessageId: posted.message.id },
	});
});

test("an empty reply fails the run", () => {
	const { state, run } = queuedRun();

	const [finished] = finishRun(state, run, { kind: "replied", reply: " \n" });

	assert.ok(finished?.kind === "run.finished");
	assert.equal(finished.outcome.kind, "failed");
});

test("a thrown error fails the run and an abort cancels it", () => {
	const { state, run } = queuedRun();

	assert.deepEqual(finishRun(state, run, { kind: "failed", error: "boom" }), [
		{
			kind: "run.finished",
			runId: run.id,
			outcome: { kind: "failed", error: "boom" },
		},
	]);
	assert.deepEqual(finishRun(state, run, { kind: "aborted" }), [
		{ kind: "run.finished", runId: run.id, outcome: { kind: "cancelled" } },
	]);
});

test("abandoning fails every unfinished run once", () => {
	const { state, run } = queuedRun();
	const second = post(state, ana.id, "@claude more");
	const finishedFirst = apply(
		second.state,
		finishRun(second.state, run, { kind: "aborted" }),
	);

	const abandoned = abandonUnfinishedRuns(finishedFirst);

	assert.deepEqual(
		abandoned.map((event) =>
			event.kind === "run.finished" ? [event.runId, event.outcome.kind] : [],
		),
		[[queuedRunIds(second.decision.events)[0], "failed"]],
	);
	assert.deepEqual(abandonUnfinishedRuns(apply(finishedFirst, abandoned)), []);
});
