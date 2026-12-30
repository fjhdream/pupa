import assert from "node:assert/strict";
import { test } from "node:test";
import { checkLimits } from "../../../../packages/contract/src/checks.ts";
import {
	type EventBody,
	Handle,
	type HumanMember,
} from "../../../../packages/contract/src/events.ts";
import { newId } from "../../../../packages/contract/src/ids.ts";
import { defaultClaudePermissions } from "../../../../packages/contract/src/permissions.ts";
import {
	emptyRoom,
	type RoomState,
	reduceRoom,
} from "../../../../packages/contract/src/room.ts";
import { Email, type User } from "../../../../packages/contract/src/web-api.ts";
import { decideCheck, proposeChecks } from "./checks.ts";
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

function joinAgent(state: RoomState, handle: string) {
	const decision = addAgent(
		state,
		{ member: ana, mayRunServerAgents: true },
		{
			handle: Handle.parse(handle),
			displayName: handle,
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
			permissions: defaultClaudePermissions,
			acceptsRisk: true,
		},
		() => undefined,
	);
	assert.ok(decision.ok);
	return { state: apply(state, decision.events), id: decision.id };
}

function checkFence(checks: Array<{ title: string; command: string }>) {
	return [
		"开工前先定验收。",
		"```pupa-check",
		JSON.stringify({ checks }),
		"```",
	].join("\n");
}

function started(state: RoomState, body: string) {
	const posted = postMessage(state, ana, body);
	assert.ok(posted.ok);
	const withMessage = apply(state, posted.events);
	const queued = posted.events.flatMap((event) =>
		event.kind === "run.queued" ? [event.run.id] : [],
	);
	const runId = queued[0];
	assert.ok(runId);
	return { state: apply(withMessage, [{ kind: "run.started", runId }]), runId };
}

const twoChecks = [
	{ title: "每小时的 error_rate 保留三位小数", command: "node accept.mjs ." },
	{ title: "报告列出全部 17 个端点", command: "node report-check.mjs" },
];

test("a reply that ends with a check fence proposes checks and loses the fence", () => {
	const agent = joinAgent(room, "claude");
	const { state, runId } = started(agent.state, "@claude 开始");

	const events = finishRun(
		state,
		{ id: runId, agentId: agent.id },
		{ kind: "replied", reply: checkFence(twoChecks) },
	);

	const reply = events[0];
	assert.ok(reply?.kind === "message.posted");
	assert.equal(reply.message.body, "开工前先定验收。");
	const proposed = events.flatMap((event) =>
		event.kind === "check.proposed" ? [event] : [],
	);
	assert.equal(proposed.length, 1);
	assert.equal(proposed[0]?.proposedBy, agent.id);
	assert.deepEqual(
		proposed[0]?.checks.map((check) => check.title),
		twoChecks.map((check) => check.title),
	);

	// Proposing is not deciding: nothing counts until a human answers.
	const after = apply(state, events);
	assert.equal(after.checks.size, 2);
	for (const check of after.checks.values()) {
		assert.equal(check.decision, undefined);
	}
	const item = after.items.at(-1);
	assert.equal(item?.kind, "check");
});

test("only a person decides a check, and the same answer twice writes nothing", () => {
	const agent = joinAgent(room, "claude");
	const { state, runId } = started(agent.state, "@claude 开始");
	const proposal = finishRun(
		state,
		{ id: runId, agentId: agent.id },
		{ kind: "replied", reply: checkFence(twoChecks) },
	);
	const after = apply(state, proposal);
	const checkId = [...after.checks.keys()][0];
	assert.ok(checkId);
	const claude = after.members.find((member) => member.id === agent.id);
	assert.ok(claude);

	assert.deepEqual(decideCheck(after, claude, checkId, true), {
		ok: false,
		reason: "forbidden",
	});
	assert.deepEqual(decideCheck(after, ana, newId.check(), true), {
		ok: false,
		reason: "not_found",
	});

	const agreed = decideCheck(after, ana, checkId, true);
	assert.ok(agreed.ok);
	assert.equal(agreed.events.length, 1);
	const frozen = apply(after, agreed.events);
	assert.equal(frozen.checks.get(checkId)?.decision?.agreed, true);
	assert.equal(frozen.checks.get(checkId)?.decision?.by, ana.id);

	const again = decideCheck(frozen, ana, checkId, true);
	assert.ok(again.ok);
	assert.deepEqual(again.events, []);

	const dropped = decideCheck(frozen, ana, checkId, false);
	assert.ok(dropped.ok);
	const now = apply(frozen, dropped.events);
	assert.equal(now.checks.get(checkId)?.decision?.agreed, false);
	// A decision replaces the earlier one in place, with no second row.
	assert.equal(now.items.filter((item) => item.kind === "check").length, 1);
});

test("the same command proposed again adds nothing to the room", () => {
	const agent = joinAgent(room, "claude");
	const state = started(agent.state, "@claude 开始").state;
	const once = apply(
		state,
		proposeChecks(state, agent.id, [
			{ title: "built.txt 存在且非空", command: "test -s built.txt" },
		]),
	);

	// A second reply says the same thing, with a different title and spacing.
	const again = proposeChecks(once, agent.id, [
		{ title: "换个说法", command: " test -s built.txt " },
	]);

	assert.deepEqual(again, []);
	assert.equal(once.checks.size, 1);
});

test("a room holds at most the cap, and later proposals are dropped", () => {
	const agent = joinAgent(room, "claude");
	let state = started(agent.state, "@claude 开始").state;
	const runId = [...state.runs.keys()][0];
	assert.ok(runId);
	const rounds = Math.ceil(checkLimits.perRoom / checkLimits.perReply) + 1;
	for (let round = 0; round < rounds; round += 1) {
		const batch = Array.from({ length: checkLimits.perReply }, (_, index) => ({
			title: `第 ${round}-${index} 条`,
			command: `true # ${round}-${index}`,
		}));
		state = apply(
			state,
			finishRun(
				state,
				{ id: runId, agentId: agent.id },
				{ kind: "replied", reply: checkFence(batch) },
			),
		);
	}
	assert.equal(state.checks.size, checkLimits.perRoom);
});
