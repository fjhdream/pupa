import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type EventBody,
	Handle,
	type HumanMember,
} from "../../../../packages/contract/src/events.ts";
import { handoffLimits } from "../../../../packages/contract/src/handoff.ts";
import { newId } from "../../../../packages/contract/src/ids.ts";
import { defaultClaudePermissions } from "../../../../packages/contract/src/permissions.ts";
import {
	emptyRoom,
	type RoomState,
	reduceRoom,
} from "../../../../packages/contract/src/room.ts";
import { Email, type User } from "../../../../packages/contract/src/web-api.ts";
import {
	deserializeRoomState,
	serializeRoomState,
} from "../../room-snapshot.ts";
import { foundDelivery, postMessage } from "./decisions.ts";
import { addAgent } from "./placement.ts";
import { finishRun } from "./run-end.ts";

const deliveryId = newId.delivery();

function apply(state: RoomState, events: EventBody[]): RoomState {
	return events.reduce(
		(current, body) =>
			reduceRoom(current, {
				deliveryId,
				seq: current.lastSeq + 1,
				at: new Date().toISOString(),
				...body,
			}),
		state,
	);
}

function queuedRunIds(events: EventBody[]) {
	return events.flatMap((event) =>
		event.kind === "run.queued" ? [event.run.id] : [],
	);
}

const owner: User & { mayRunServerAgents: boolean } = {
	id: newId.user(),
	email: Email.parse("ana@example.com"),
	displayName: "Ana",
	mayRunServerAgents: false,
};

function foundedRoom() {
	const decision = foundDelivery(owner);
	assert.ok(decision.ok);
	const state = apply(emptyRoom, decision.events);
	const ana = state.members[0];
	assert.ok(ana?.kind === "human");
	return { state, ana: ana as HumanMember };
}

const { state: room, ana } = foundedRoom();

function joinAgent(
	state: RoomState,
	handle: string,
	permissions = defaultClaudePermissions,
) {
	const decision = addAgent(
		state,
		{ member: ana, mayRunServerAgents: true },
		{
			handle: Handle.parse(handle),
			displayName: handle,
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
			permissions,
			acceptsRisk: true,
		},
		() => undefined,
	);
	assert.ok(decision.ok);
	return { state: apply(state, decision.events), id: decision.id };
}

function handoffFence(handle: string) {
	return [
		"Done.",
		"```pupa-handoff",
		JSON.stringify({ to: handle }),
		"```",
	].join("\n");
}

function runOf(state: RoomState, body: string) {
	const posted = postMessage(state, ana, body);
	assert.ok(posted.ok);
	const withMessage = apply(state, posted.events);
	const [runId] = queuedRunIds(posted.events);
	assert.ok(runId);
	return {
		state: apply(withMessage, [{ kind: "run.started", runId }]),
		runId,
		messageId: posted.id,
	};
}

test("a reply that ends with a handoff fence queues the agent it names", () => {
	const first = joinAgent(room, "claude");
	const second = joinAgent(first.state, "codex");
	const { state, runId } = runOf(second.state, "@claude start");

	const events = finishRun(
		state,
		{ id: runId, agentId: first.id },
		{ kind: "replied", reply: handoffFence("@codex") },
	);

	const reply = events[0];
	assert.ok(reply?.kind === "message.posted");
	const queued = events.flatMap((event) =>
		event.kind === "run.queued" ? [event.run] : [],
	);
	assert.equal(queued.length, 1);
	assert.equal(queued[0]?.agentId, second.id);
	assert.equal(queued[0]?.triggerMessageId, reply.message.id);
	assert.equal(queued[0]?.hop, 2);
});

test("the handoff fence leaves the message the room shows", () => {
	const first = joinAgent(room, "claude");
	const second = joinAgent(first.state, "codex");
	const { state, runId } = runOf(second.state, "@claude start");

	const events = finishRun(
		state,
		{ id: runId, agentId: first.id },
		{ kind: "replied", reply: handoffFence("@codex") },
	);

	const reply = events[0];
	assert.ok(reply?.kind === "message.posted");
	assert.equal(reply.message.body, "Done.");
	assert.equal(queuedRunIds(events).length, 1);
});

test("an agent hands off to another agent, never to itself or a human", () => {
	const first = joinAgent(room, "claude");
	const { state, runId } = runOf(first.state, "@claude start");

	for (const handle of ["@claude", "@ana", "@nobody"]) {
		const events = finishRun(
			state,
			{ id: runId, agentId: first.id },
			{ kind: "replied", reply: handoffFence(handle) },
		);
		assert.deepEqual(queuedRunIds(events), [], handle);
	}
});

test("an agent naming another agent in prose starts nothing", () => {
	const first = joinAgent(room, "claude");
	const second = joinAgent(first.state, "codex");
	const { state, runId } = runOf(second.state, "@claude start");

	const events = finishRun(
		state,
		{ id: runId, agentId: first.id },
		{ kind: "replied", reply: "@codex can take the rest from here." },
	);

	assert.deepEqual(queuedRunIds(events), []);
	const reply = events[0];
	assert.ok(reply?.kind === "message.posted");
	assert.deepEqual(reply.message.mentions, [second.id]);
});

test("the handoff chain stops at the hop cap", () => {
	const first = joinAgent(room, "claude");
	const second = joinAgent(first.state, "codex");
	const started = runOf(second.state, "@claude start");
	const lastRunId = newId.run();
	const atCap = apply(started.state, [
		{
			kind: "run.queued",
			run: {
				id: lastRunId,
				agentId: first.id,
				triggerMessageId: started.messageId,
				hop: handoffLimits.hopCap,
			},
		},
		{ kind: "run.started", runId: lastRunId },
	]);

	const events = finishRun(
		atCap,
		{ id: lastRunId, agentId: first.id },
		{ kind: "replied", reply: handoffFence("@codex") },
	);

	assert.deepEqual(queuedRunIds(events), []);
});

test("a room reloaded from its snapshot still stops at the hop cap", () => {
	const first = joinAgent(room, "claude");
	const second = joinAgent(first.state, "codex");
	const started = runOf(second.state, "@claude start");
	const lastRunId = newId.run();
	const atCap = apply(started.state, [
		{
			kind: "run.queued",
			run: {
				id: lastRunId,
				agentId: first.id,
				triggerMessageId: started.messageId,
				hop: handoffLimits.hopCap,
			},
		},
		{ kind: "run.started", runId: lastRunId },
	]);
	const reloaded = deserializeRoomState(serializeRoomState(atCap));

	assert.equal(reloaded.runs.get(lastRunId)?.hop, handoffLimits.hopCap);
	const events = finishRun(
		reloaded,
		{ id: lastRunId, agentId: first.id },
		{ kind: "replied", reply: handoffFence("@codex") },
	);

	assert.deepEqual(queuedRunIds(events), []);
});

test("an agent cannot hand work to an agent with loosened access", () => {
	const first = joinAgent(room, "claude");
	const loose = joinAgent(first.state, "codex", {
		...defaultClaudePermissions,
		permissionMode: "bypassPermissions",
	});
	const { state: running, runId } = runOf(loose.state, "@claude start");

	const events = finishRun(
		running,
		{ id: runId, agentId: first.id },
		{ kind: "replied", reply: handoffFence("@codex") },
	);

	assert.deepEqual(queuedRunIds(events), []);
});
