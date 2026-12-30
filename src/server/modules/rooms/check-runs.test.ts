import assert from "node:assert/strict";
import { test } from "node:test";
import type { CheckOutcome } from "../../../../packages/contract/src/checks.ts";
import {
	type EventBody,
	Handle,
	type HumanMember,
} from "../../../../packages/contract/src/events.ts";
import { type CheckId, newId } from "../../../../packages/contract/src/ids.ts";
import { defaultClaudePermissions } from "../../../../packages/contract/src/permissions.ts";
import {
	emptyRoom,
	type RoomState,
	reduceRoom,
} from "../../../../packages/contract/src/room.ts";
import type { Thinking } from "../../../../packages/contract/src/thinking.ts";
import { Email, type User } from "../../../../packages/contract/src/web-api.ts";
import { agreedChecks, checkRunEvents } from "./check-runs.ts";
import { decideCheck } from "./checks.ts";
import { foundDelivery, postMessage } from "./decisions.ts";
import { addAgent } from "./placement.ts";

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

const passed: CheckOutcome = {
	status: "passed",
	exitCode: 0,
	excerpt: "24",
	durationMs: 12,
};
const failed: CheckOutcome = {
	status: "failed",
	exitCode: 1,
	excerpt: "expected 24 rows, got 23",
	durationMs: 14,
};

// A room where Ana agreed to one check and the agent has just replied, with
// the reply's run still open so the check outcome can land on it.
function roomWithAgreedCheck({
	repair = false,
	agreed = true,
	authorizesRun = true,
	sync,
	thinking,
}: {
	repair?: boolean;
	agreed?: boolean;
	authorizesRun?: boolean;
	sync?: { push?: boolean; pull?: boolean };
	thinking?: Thinking;
} = {}) {
	const joined = joinAgent(room, "claude");
	const proposed = apply(joined.state, [
		{
			kind: "check.proposed",
			proposedBy: joined.id,
			checks: [
				{
					id: newId.check(),
					title: "导出有 24 行",
					command: "wc -l out.csv",
				},
			],
		},
	]);
	const checkId = [...proposed.checks.keys()][0] as CheckId;
	const decided = decideCheck(proposed, ana, checkId, agreed, authorizesRun);
	assert.ok(decided.ok);
	const withDecision = apply(proposed, decided.events);
	const posted = postMessage(withDecision, ana, "@claude 跑一遍");
	assert.ok(posted.ok);
	const withMessage = apply(withDecision, posted.events);
	const runId = posted.events.flatMap((event) =>
		event.kind === "run.queued" ? [event.run.id] : [],
	)[0];
	assert.ok(runId);
	const started = apply(withMessage, [
		...(repair || sync !== undefined || thinking !== undefined
			? [
					{
						kind: "run.queued" as const,
						run: {
							id: runId,
							agentId: joined.id,
							triggerMessageId: posted.id,
							...(repair ? { repair: true } : {}),
							...(sync === undefined ? {} : { sync }),
							...(thinking === undefined ? {} : { thinking }),
						},
					},
				]
			: []),
		{ kind: "run.started", runId },
	]);
	return {
		state: started,
		agentId: joined.id,
		runId,
		checkId,
		messageId: posted.id,
	};
}

test("a passing check is recorded and asks for nothing else", () => {
	const { state, agentId, runId, checkId, messageId } = roomWithAgreedCheck();

	const events = checkRunEvents(
		state,
		{ id: runId, agentId },
		[{ checkId, outcome: passed }],
		messageId,
	);

	assert.deepEqual(
		events.map((event) => event.kind),
		["check.ran"],
	);
});

test("a failing check is recorded and buys exactly one repair run", () => {
	const { state, agentId, runId, checkId, messageId } = roomWithAgreedCheck();

	const events = checkRunEvents(
		state,
		{ id: runId, agentId },
		[{ checkId, outcome: failed }],
		messageId,
	);

	assert.deepEqual(
		events.map((event) => event.kind),
		["check.ran", "run.queued"],
	);
	const queued = events.find((event) => event.kind === "run.queued");
	assert.equal(queued?.run.repair, true);
	assert.equal(queued?.run.agentId, agentId);
	assert.equal(queued?.run.triggerMessageId, messageId);
	const after = apply(state, events);
	assert.equal(after.checks.get(checkId)?.lastRun?.status, "failed");
	assert.equal(after.checks.get(checkId)?.lastRun?.runId, runId);
});

test("the repair run keeps the sync the person chose", () => {
	const { state, agentId, runId, checkId, messageId } = roomWithAgreedCheck({
		sync: { push: false },
	});

	const events = checkRunEvents(
		state,
		{ id: runId, agentId },
		[{ checkId, outcome: failed }],
		messageId,
	);

	const queued = events.find((event) => event.kind === "run.queued");
	assert.deepEqual(queued?.run.sync, { push: false });
});

test("the repair run thinks the way the run that failed thought", () => {
	const thinking: Thinking = {
		runner: "claude-code",
		effort: "high",
		ultracode: false,
	};
	const { state, agentId, runId, checkId, messageId } = roomWithAgreedCheck({
		thinking,
	});

	const events = checkRunEvents(
		state,
		{ id: runId, agentId },
		[{ checkId, outcome: failed }],
		messageId,
	);

	const queued = events.find((event) => event.kind === "run.queued");
	assert.deepEqual(queued?.run.thinking, thinking);
});

test("a repair run that fails the same check buys no second repair", () => {
	const { state, agentId, runId, checkId, messageId } = roomWithAgreedCheck({
		repair: true,
	});

	const events = checkRunEvents(
		state,
		{ id: runId, agentId },
		[{ checkId, outcome: failed }],
		messageId,
	);

	assert.deepEqual(
		events.map((event) => event.kind),
		["check.ran"],
	);
});

test("a check agreed without authorizing the run is shown, not run", () => {
	const { state, checkId } = roomWithAgreedCheck({ authorizesRun: false });

	assert.equal(state.checks.get(checkId)?.decision?.agreed, true);
	assert.deepEqual(agreedChecks(state), []);
});

test("a check the room did not agree to is not run and not recorded", () => {
	const { state, agentId, runId, checkId, messageId } = roomWithAgreedCheck({
		agreed: false,
	});

	const events = checkRunEvents(
		state,
		{ id: runId, agentId },
		[{ checkId, outcome: failed }],
		messageId,
	);

	assert.deepEqual(events, []);
});
