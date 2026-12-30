import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type AgentMember,
	type EventBody,
	Handle,
	type HumanMember,
} from "../../../../packages/contract/src/events.ts";
import { newId } from "../../../../packages/contract/src/ids.ts";
import {
	type OwnerCommand,
	ownerCommandLimits,
} from "../../../../packages/contract/src/owner-commands.ts";
import { defaultClaudePermissions } from "../../../../packages/contract/src/permissions.ts";
import {
	emptyRoom,
	followUpRun,
	type RoomState,
	type Run,
	reduceRoom,
} from "../../../../packages/contract/src/room.ts";
import type { Thinking } from "../../../../packages/contract/src/thinking.ts";
import { version } from "../../../../packages/contract/src/version.ts";
import {
	askOwner,
	continuingGuidance,
	continuingRun,
	decideCommand,
	mayAskOwner,
} from "./owner-commands.ts";

const deliveryId = newId.delivery();
const askedAt = Date.parse("2026-12-22T03:00:00.000Z");
const hold = { nowMs: askedAt, holdMs: 1_000 };

const ana: HumanMember = {
	id: newId.member(),
	kind: "human",
	handle: Handle.parse("ana"),
	displayName: "Ana",
	userId: newId.user(),
	role: "owner",
};

function agentOn(sandbox: boolean): AgentMember {
	return {
		id: newId.member(),
		kind: "agent",
		handle: Handle.parse("claude"),
		displayName: "Claude",
		agent: {
			runner: "claude-code",
			model: "claude-haiku-5-5",
			permissions: defaultClaudePermissions,
			host: {
				kind: "machine",
				machineId: newId.machine(),
				machineName: "laptop",
				...(sandbox ? { sandbox: true as const } : {}),
			},
		},
	};
}

const claude = agentOn(false);
const runId = newId.run();
const thinking: Thinking = {
	runner: "claude-code",
	effort: "high",
	ultracode: false,
};

function after(state: RoomState, events: readonly EventBody[]): RoomState {
	return events.reduce(
		(current, body) =>
			reduceRoom(current, {
				deliveryId,
				seq: current.lastSeq + 1,
				at: new Date(askedAt).toISOString(),
				...body,
			}),
		state,
	);
}

const running = after(emptyRoom, [
	{ kind: "member.joined", member: ana },
	{ kind: "member.joined", member: claude },
	{
		kind: "run.queued",
		run: {
			id: runId,
			agentId: claude.id,
			triggerMessageId: newId.message(),
			hop: 3,
			sync: { push: false },
			thinking,
		},
	},
	{ kind: "run.started", runId },
]);

function push(): OwnerCommand {
	return {
		id: newId.ownerCommand(),
		command: "git push",
		reason: "开 PR",
	};
}

function asked(state: RoomState, command: OwnerCommand): RoomState {
	return after(state, askOwner(state, runId, command, ana.id, hold).events);
}

test("a request waits until the hold is over, then parks", () => {
	const command = push();
	const state = asked(running, command);
	function answerAt(ms: number) {
		return askOwner(state, runId, command, ana.id, {
			nowMs: askedAt + ms,
			holdMs: 1_000,
		});
	}
	assert.deepEqual(answerAt(999), { answer: "waiting", events: [] });
	assert.deepEqual(answerAt(1_000), {
		answer: "parked",
		events: [{ kind: "command.parked", commandId: command.id }],
	});
});

test("nobody is asked for one command too many, or when the owner is not in the room", () => {
	const refused = { answer: "refused", events: [] };
	assert.deepEqual(askOwner(running, runId, push(), undefined, hold), refused);
	let state = running;
	for (let index = 0; index < ownerCommandLimits.perRun; index += 1) {
		state = asked(state, push());
	}
	assert.equal(state.commands.size, ownerCommandLimits.perRun);
	assert.deepEqual(askOwner(state, runId, push(), ana.id, hold), refused);
});

test("the run a late yes starts works the way the asking run worked, and there is one", () => {
	const command = push();
	const parked = after(asked(running, command), [
		{ kind: "command.parked", commandId: command.id },
	]);
	const decision = decideCommand(parked, ana, command.id, true, ana.userId);
	assert.ok(decision.ok);
	const state = after(parked, decision.events);
	const events = continuingRun(state, command.id);
	assert.partialDeepStrictEqual(events, [
		{
			kind: "run.queued",
			run: {
				agentId: claude.id,
				hop: 3,
				sync: { push: false },
				thinking,
				continues: command.id,
			},
		},
	]);
	assert.deepEqual(continuingRun(after(state, events), command.id), []);
});

test("a continuing run is told who allowed which command until the yes is used", () => {
	const command = { ...push(), cwd: "repo" };
	const state = after(asked(running, command), [
		{ kind: "command.parked", commandId: command.id },
		{
			kind: "command.decided",
			commandId: command.id,
			by: ana.id,
			allowed: true,
		},
	]);
	const run = { continues: command.id };
	const [text, ...more] = continuingGuidance(state, run);
	assert.deepEqual(more, []);
	assert.match(text ?? "", /Ana \(@ana\)/);
	assert.match(text ?? "", /allowed once/);
	assert.ok(
		text?.includes('{"command":"git push","reason":"开 PR","cwd":"repo"}'),
	);
	assert.deepEqual(continuingGuidance(state, {}), []);
	const used = after(state, [
		{
			kind: "command.claimed",
			commandId: command.id,
			runId,
			claimId: newId.ownerCommand(),
		},
	]);
	assert.deepEqual(continuingGuidance(used, run), []);
});

test("runs that continue different commands do not stand in for each other", () => {
	const commands = [push(), { ...push(), command: "gh pr create" }];
	const queued = commands.reduce((state, command) => {
		const open = after(asked(state, command), [
			{ kind: "command.parked", commandId: command.id },
			{
				kind: "command.decided",
				commandId: command.id,
				by: ana.id,
				allowed: true,
			},
		]);
		return after(open, continuingRun(open, command.id));
	}, running);
	function followUp(state: RoomState, run: Run) {
		return followUpRun([...state.runs.values()], run)?.id;
	}
	const [asking, first, second] = [...queued.runs.values()];
	assert.ok(asking && first && second);
	assert.equal(followUp(queued, asking), second.id);
	assert.equal(followUp(queued, first), undefined);
	const { agentId, triggerMessageId } = first;
	const retry = newId.run();
	const retried = after(queued, [
		{ kind: "run.queued", run: { id: retry, agentId, triggerMessageId } },
	]);
	assert.equal(followUp(retried, first), retry);

	// The run that asked came first and succeeded. It is no retry of this one.
	const done = after(queued, [
		{
			kind: "run.finished",
			runId,
			outcome: { kind: "succeeded", replyMessageId: newId.message() },
		},
	]);
	assert.equal(followUp(done, second), undefined);
});

test("only a member's own computer with a new enough program gets the tool", () => {
	assert.equal(mayAskOwner(claude, version("2.6.0")), true);
	assert.equal(mayAskOwner(claude, version("2.5.0")), false);
	assert.equal(mayAskOwner(agentOn(true), version("2.6.0")), false);
	const onServer: AgentMember = {
		...claude,
		agent: {
			runner: "claude-code",
			model: "claude-haiku-5-5",
			permissions: defaultClaudePermissions,
			host: { kind: "server" },
		},
	};
	assert.equal(mayAskOwner(onServer, version("2.6.0")), false);
});

test("with auto-approve on, a new request is allowed for the owner and used at once", () => {
	const command = push();
	const decision = askOwner(running, runId, command, ana.id, {
		...hold,
		autoApprove: true,
	});
	assert.equal(decision.answer, "allowed");
	const state = after(running, decision.events);
	const stored = state.commands.get(command.id);
	assert.deepEqual(stored?.status, {
		kind: "decided",
		allowed: true,
		by: ana.id,
		at: new Date(askedAt).toISOString(),
		late: false,
		auto: true,
	});
	assert.deepEqual(stored?.claim, { runId, claimId: command.id });
	// Asking again with the same id reads the yes and does not claim twice.
	assert.deepEqual(askOwner(state, runId, command, ana.id, hold), {
		answer: "allowed",
		events: [],
	});
	assert.deepEqual(continuingRun(state, command.id), []);
});

test("auto-approve turned on while a run waits allows that request, not a parked one", () => {
	const waiting = push();
	const waited = asked(running, waiting);
	const decision = askOwner(waited, runId, waiting, ana.id, {
		...hold,
		autoApprove: true,
	});
	assert.equal(decision.answer, "allowed");
	assert.partialDeepStrictEqual(
		after(waited, decision.events).commands.get(waiting.id),
		{ status: { kind: "decided", allowed: true, auto: true } },
	);

	const parked = push();
	const state = after(asked(running, parked), [
		{ kind: "command.parked", commandId: parked.id },
	]);
	assert.deepEqual(
		askOwner(state, runId, parked, ana.id, { ...hold, autoApprove: true }),
		{ answer: "parked", events: [] },
	);
});

test("auto-approve does not lift the per-run limit or stand in for a missing owner", () => {
	const on = { ...hold, autoApprove: true };
	assert.deepEqual(askOwner(running, runId, push(), undefined, on), {
		answer: "refused",
		events: [],
	});
	let state = running;
	for (let index = 0; index < ownerCommandLimits.perRun; index += 1) {
		state = after(state, askOwner(state, runId, push(), ana.id, on).events);
	}
	assert.deepEqual(askOwner(state, runId, push(), ana.id, on), {
		answer: "refused",
		events: [],
	});
});
