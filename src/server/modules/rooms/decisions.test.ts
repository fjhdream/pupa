import assert from "node:assert/strict";
import { test } from "node:test";
import { contextLimits } from "../../../../packages/contract/src/context.ts";
import {
	type EventBody,
	Handle,
	type HumanMember,
	type RunFailure,
} from "../../../../packages/contract/src/events.ts";
import { type MemberId, newId } from "../../../../packages/contract/src/ids.ts";
import {
	defaultClaudePermissions,
	defaultCodexPermissions,
	defaultCursorPermissions,
} from "../../../../packages/contract/src/permissions.ts";
import {
	emptyRoom,
	type RoomState,
	reduceRoom,
} from "../../../../packages/contract/src/room.ts";
import { Email, type User } from "../../../../packages/contract/src/web-api.ts";
import {
	ArtifactName,
	MountName,
	Sha256,
} from "../../../../packages/contract/src/workspaces.ts";
import type { Invite } from "../../store.ts";
import {
	abandonUnfinishedRuns,
	acceptArtifact,
	acceptInvite,
	addAgent,
	finishRun,
	foundDelivery,
	type Inviter,
	inviteState,
	join,
	patchContext,
	planRecovery,
	postMessage,
	updateWorkspacePolicy,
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

const user = (
	email: string,
	displayName: string,
): User & { mayRunServerAgents: boolean } => ({
	id: newId.user(),
	email: Email.parse(email),
	displayName,
	mayRunServerAgents: false,
});

const anaUser = user("ana@example.com", "Ana");

const founded = () => {
	const decision = foundDelivery(anaUser);
	assert.ok(decision.ok);
	const state = apply(emptyRoom, decision.events);
	const ana = state.members[0];
	assert.ok(ana?.kind === "human");
	return { state, ana };
};

const { state: room, ana } = founded();

const humanAt = (state: RoomState, index: number): HumanMember => {
	const member = state.members[index];
	assert.ok(member?.kind === "human");
	return member;
};

const joinAgent = (state: RoomState, handle: string) => {
	const decision = addAgent(
		state,
		{ member: ana, mayRunServerAgents: true },
		{
			handle: Handle.parse(handle),
			displayName: handle,
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
		},
		() => undefined,
	);
	assert.ok(decision.ok);
	return { state: apply(state, decision.events), id: decision.id };
};

const post = (state: RoomState, body: string) => {
	const decision = postMessage(state, ana, body);
	assert.ok(decision.ok);
	return { state: apply(state, decision.events), decision };
};

test("founding a delivery joins its creator as the owner", () => {
	assert.deepEqual(ana, {
		id: ana.id,
		kind: "human",
		handle: "ana",
		displayName: "Ana",
		userId: anaUser.id,
		role: "owner",
	});
});

test("a joining human's handle comes from the name, else the email, else member", () => {
	const handleOf = (joining: User) => {
		const { events } = join(room, joining);
		const [joined] = events;
		assert.ok(joined?.kind === "member.joined");
		return joined.member.handle;
	};

	assert.equal(handleOf(user("bo@example.com", "Bo Chen")), "bo-chen");
	assert.equal(handleOf(user("li.wei@example.com", "小伟")), "li-wei");
	assert.equal(handleOf(user("_@example.com", "小伟")), "member");
});

test("a joining human whose handle is taken gets a numeric suffix", () => {
	const second = join(room, user("ana@other.example", "Ana"));
	const withSecond = apply(room, second.events);
	const third = join(withSecond, user("ana@third.example", "Ana"));
	const withThird = apply(withSecond, third.events);

	assert.deepEqual(
		withThird.members.map((member) => member.handle),
		["ana", "ana-2", "ana-3"],
	);
	assert.equal(humanAt(withThird, 1).role, "member");
});

test("joining twice keeps the first membership", () => {
	assert.deepEqual(join(room, anaUser), { ok: true, id: ana.id, events: [] });
});

test("adding an agent emits its member.joined with its host", () => {
	const machine = {
		id: newId.machine(),
		ownerId: anaUser.id,
		name: "laptop",
		createdAt: new Date().toISOString(),
	};
	const decision = addAgent(
		room,
		{ member: ana, mayRunServerAgents: true },
		{
			handle: Handle.parse("claude"),
			displayName: "Claude",
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: {
				kind: "machine",
				machineId: machine.id,
				acceptsRoomCommands: true,
			},
		},
		(id) => (id === machine.id ? machine : undefined),
	);

	assert.ok(decision.ok);
	const joined = decision.events[0];
	assert.ok(joined?.kind === "member.joined" && joined.member.kind === "agent");
	const workspace = joined.member.agent.workspace;
	assert.ok(workspace);
	assert.deepEqual(decision.events, [
		{
			kind: "member.joined",
			member: {
				id: decision.id,
				kind: "agent",
				handle: "claude",
				displayName: "Claude",
				agent: {
					runner: "claude-code",
					model: "claude-haiku-5-5",
					host: {
						kind: "machine",
						machineId: machine.id,
						machineName: "laptop",
					},
					permissions: defaultClaudePermissions,
					thinking: {
						runner: "claude-code",
						effort: "medium",
						ultracode: false,
					},
					workspace: {
						id: workspace.id,
						backing: { kind: "remote-desk" },
						syncMode: "auto",
					},
				},
			},
		},
	]);
});

test("a codex agent is placed on the caller's machine", () => {
	const machine = {
		id: newId.machine(),
		ownerId: anaUser.id,
		name: "laptop",
		createdAt: new Date().toISOString(),
	};
	const decision = addAgent(
		room,
		{ member: ana, mayRunServerAgents: false },
		{
			handle: Handle.parse("codex"),
			displayName: "Codex",
			runner: "codex",
			model: "gpt-6.2-sol",
			host: {
				kind: "machine",
				machineId: machine.id,
				acceptsRoomCommands: true,
			},
		},
		(id) => (id === machine.id ? machine : undefined),
	);
	assert.ok(decision.ok);
	const joined = decision.events[0];
	assert.ok(joined?.kind === "member.joined" && joined.member.kind === "agent");
	const workspace = joined.member.agent.workspace;
	assert.ok(workspace);
	assert.deepEqual(decision.events, [
		{
			kind: "member.joined",
			member: {
				id: decision.id,
				kind: "agent",
				handle: "codex",
				displayName: "Codex",
				agent: {
					runner: "codex",
					model: "gpt-6.2-sol",
					host: {
						kind: "machine",
						machineId: machine.id,
						machineName: "laptop",
					},
					permissions: defaultCodexPermissions,
					thinking: {
						runner: "codex",
						modelReasoningEffort: null,
						serviceTier: null,
					},
					workspace: {
						id: workspace.id,
						backing: { kind: "remote-desk" },
						syncMode: "auto",
					},
				},
			},
		},
	]);
});

test("only an administrator places an agent on the server, whatever their role", () => {
	const onServer = {
		handle: Handle.parse("claude"),
		displayName: "Claude",
		runner: "claude-code" as const,
		model: "claude-haiku-5-5" as const,
		host: { kind: "server" as const },
	};
	const bo = humanAt(
		apply(room, join(room, { ...anaUser, id: newId.user() }).events),
		1,
	);

	assert.deepEqual(
		addAgent(
			room,
			{ member: ana, mayRunServerAgents: false },
			onServer,
			() => undefined,
		),
		{
			ok: false,
			rejection: {
				kind: "admin_only",
				action: "add an agent that runs on the server",
			},
		},
	);
	assert.equal(bo.role, "member");
	assert.ok(
		addAgent(
			room,
			{ member: bo, mayRunServerAgents: true },
			onServer,
			() => undefined,
		).ok,
	);
});

test("a loosening permission is stored only after it is confirmed", () => {
	const request = {
		handle: Handle.parse("claude"),
		displayName: "Claude",
		runner: "claude-code" as const,
		model: "claude-haiku-5-5" as const,
		host: { kind: "server" as const },
		permissions: {
			...defaultClaudePermissions,
			permissionMode: "bypassPermissions" as const,
		},
	};
	assert.deepEqual(
		addAgent(
			room,
			{ member: ana, mayRunServerAgents: true },
			request,
			() => undefined,
		),
		{ ok: false, rejection: { kind: "risk_unconfirmed" } },
	);
	const confirmed = addAgent(
		room,
		{ member: ana, mayRunServerAgents: true },
		{ ...request, acceptsRisk: true },
		() => undefined,
	);
	assert.ok(confirmed.ok);
	assert.equal(confirmed.events[0]?.kind, "member.joined");
	if (confirmed.events[0]?.kind !== "member.joined") return;
	assert.equal(confirmed.events[0].member.kind, "agent");
	if (confirmed.events[0].member.kind !== "agent") return;
	assert.equal(confirmed.events[0].member.agent.runner, "claude-code");
	if (confirmed.events[0].member.agent.runner !== "claude-code") return;
	assert.equal(
		confirmed.events[0].member.agent.permissions?.permissionMode,
		"bypassPermissions",
	);
});

test("codex and cursor loosening is stored only after it is confirmed", () => {
	const machine = {
		id: newId.machine(),
		ownerId: anaUser.id,
		name: "laptop",
		createdAt: new Date().toISOString(),
	};
	const host = {
		kind: "machine" as const,
		machineId: machine.id,
		acceptsRoomCommands: true as const,
	};
	const codex = {
		handle: Handle.parse("codex"),
		displayName: "Codex",
		runner: "codex" as const,
		model: "gpt-6.2-sol" as const,
		host,
		permissions: {
			...defaultCodexPermissions,
			sandbox: "danger-full-access" as const,
		},
	};
	assert.deepEqual(
		addAgent(room, { member: ana, mayRunServerAgents: false }, codex, (id) =>
			id === machine.id ? machine : undefined,
		),
		{ ok: false, rejection: { kind: "risk_unconfirmed" } },
	);
	assert.equal(
		addAgent(
			room,
			{ member: ana, mayRunServerAgents: false },
			{ ...codex, acceptsRisk: true },
			(id) => (id === machine.id ? machine : undefined),
		).ok,
		true,
	);

	const cursor = {
		handle: Handle.parse("cursor"),
		displayName: "Cursor",
		runner: "cursor" as const,
		model: "grok-4.7" as const,
		host,
		permissions: { sandbox: "disabled" as const, force: true },
	};
	assert.deepEqual(
		addAgent(room, { member: ana, mayRunServerAgents: false }, cursor, (id) =>
			id === machine.id ? machine : undefined,
		),
		{ ok: false, rejection: { kind: "risk_unconfirmed" } },
	);
	const disabledOnly = {
		...cursor,
		handle: Handle.parse("cursor-box"),
		permissions: { sandbox: "disabled" as const, force: false },
	};
	assert.equal(
		addAgent(
			room,
			{ member: ana, mayRunServerAgents: false },
			disabledOnly,
			(id) => (id === machine.id ? machine : undefined),
		).ok,
		false,
	);
	const forceOnly = {
		...cursor,
		handle: Handle.parse("cursor-force"),
		permissions: { sandbox: "enabled" as const, force: true },
	};
	assert.equal(
		addAgent(
			room,
			{ member: ana, mayRunServerAgents: false },
			{ ...forceOnly, acceptsRisk: true },
			(id) => (id === machine.id ? machine : undefined),
		).ok,
		true,
	);
});

test("adding an agent with a handle already in the room is rejected", () => {
	const { state } = joinAgent(room, "claude");

	for (const handle of ["claude", "ana"]) {
		assert.deepEqual(
			addAgent(
				state,
				{ member: ana, mayRunServerAgents: true },
				{
					handle: Handle.parse(handle),
					displayName: "Someone",
					runner: "claude-code",
					model: "claude-opus-5-5",
					host: { kind: "server" },
				},
				() => undefined,
			),
			{ ok: false, rejection: { kind: "handle_taken", handle } },
		);
	}
});

test("a message is authored by the posting member and queues one run per mentioned agent", () => {
	const claude = joinAgent(room, "claude");
	const codex = joinAgent(claude.state, "codex");

	const decision = postMessage(
		codex.state,
		ana,
		"@codex and @claude, then @claude again, cc @ana",
	);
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
	const { state } = joinAgent(room, "claude");

	const { decision } = post(state, "notes for @ana only");

	assert.deepEqual(
		decision.events.map((event) => event.kind),
		["message.posted"],
	);
});

test("a handle quoted as code queues no run", () => {
	const { state } = joinAgent(room, "claude");

	const decision = postMessage(state, ana, "type `@claude` to assign work");
	assert.ok(decision.ok);

	assert.deepEqual(queuedRunIds(decision.events), []);
});

const openInvite = (overrides: Partial<Invite> = {}): Invite => ({
	tokenHash: "hash",
	deliveryId,
	deliveryTitle: "Beta",
	email: Email.parse("bo@example.com"),
	inviterName: "Ana",
	createdAt: "2026-11-24T00:00:00.000Z",
	expiresAt: "2026-12-01T00:00:00.000Z",
	acceptedAt: null,
	...overrides,
});

test("an invite is open until it expires or someone accepts it", () => {
	const before = new Date("2026-11-30T23:59:59.000Z");
	const at = new Date("2026-12-01T00:00:00.000Z");

	assert.equal(inviteState(room, openInvite(), anaUser, before), "open");
	assert.equal(inviteState(room, openInvite(), anaUser, at), "expired");
	assert.equal(
		inviteState(
			room,
			openInvite({ acceptedAt: before.toISOString() }),
			anaUser,
			before,
		),
		"accepted",
	);
});

const orgMember = { guest: false, admitsGuests: true };

test("only the invited email can accept an open invite", () => {
	const now = new Date("2026-11-25T00:00:00.000Z");
	const bo = user("bo@example.com", "Bo");

	const accepted = acceptInvite(
		room,
		bo,
		openInvite(),
		anaUser,
		now,
		orgMember,
	);
	assert.ok(accepted.ok);
	assert.equal(humanAt(apply(room, accepted.events), 1).userId, bo.id);
	assert.deepEqual(
		acceptInvite(
			room,
			user("eve@example.com", "Eve"),
			openInvite(),
			anaUser,
			now,
			orgMember,
		),
		{ ok: false, rejection: { kind: "wrong_account" } },
	);
	assert.deepEqual(
		acceptInvite(
			room,
			bo,
			openInvite({ acceptedAt: now.toISOString() }),
			anaUser,
			now,
			orgMember,
		),
		{ ok: false, rejection: { kind: "invite_closed", state: "accepted" } },
	);
});

test("a guest accepts a delivery invite only while delivery invites admit guests", () => {
	const now = new Date("2026-11-25T00:00:00.000Z");
	const bo = user("bo@example.com", "Bo");
	const asGuest = (admitsGuests: boolean) =>
		acceptInvite(room, bo, openInvite(), anaUser, now, {
			guest: true,
			admitsGuests,
		});

	assert.ok(asGuest(true).ok);
	assert.deepEqual(asGuest(false), {
		ok: false,
		rejection: { kind: "guest_refused" },
	});
});

test("an invite stays open only while the person who made it may still invite", () => {
	const now = new Date("2026-11-25T00:00:00.000Z");
	const bo = user("bo@example.com", "Bo");
	const withBo = apply(room, join(room, bo).events);
	const withAgent = joinAgent(withBo, "claude").state;
	const admin = { ...bo, mayRunServerAgents: true };
	const stateFrom = (state: RoomState, inviter: Inviter | undefined) =>
		inviteState(state, openInvite(), inviter, now);

	assert.equal(stateFrom(withBo, anaUser), "open");
	assert.equal(stateFrom(withBo, bo), "expired");
	assert.equal(stateFrom(withBo, user("eve@example.com", "Eve")), "expired");
	assert.equal(stateFrom(withBo, undefined), "expired");
	assert.equal(stateFrom(withAgent, anaUser), "expired");
	assert.equal(stateFrom(withAgent, admin), "open");
	assert.deepEqual(
		acceptInvite(
			withAgent,
			user("bo@example.com", "Bo"),
			openInvite(),
			anaUser,
			now,
			orgMember,
		),
		{ ok: false, rejection: { kind: "invite_closed", state: "expired" } },
	);
});

const queuedRun = () => {
	const claude = joinAgent(room, "claude");
	const { state, decision } = post(claude.state, "@claude go");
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
	assert.deepEqual(finished.outcome, {
		kind: "failed",
		failure: { reason: "no-reply" },
	});
});

test("a failure keeps its reason and an abort cancels the run", () => {
	const { state, run } = queuedRun();
	const failure: RunFailure = { reason: "agent", detail: "boom" };

	assert.deepEqual(finishRun(state, run, { kind: "failed", failure }), [
		{
			kind: "run.finished",
			runId: run.id,
			outcome: { kind: "failed", failure },
		},
	]);
	assert.deepEqual(finishRun(state, run, { kind: "aborted" }), [
		{ kind: "run.finished", runId: run.id, outcome: { kind: "cancelled" } },
	]);
});

test("abandoning fails every unfinished run once", () => {
	const { state, run } = queuedRun();
	const second = post(state, "@claude more");
	const finishedFirst = apply(
		second.state,
		finishRun(second.state, run, { kind: "aborted" }),
	);

	const abandoned = abandonUnfinishedRuns(finishedFirst);

	assert.deepEqual(abandoned, [
		{
			kind: "run.finished",
			runId: queuedRunIds(second.decision.events)[0],
			outcome: { kind: "failed", failure: { reason: "server-restarted" } },
		},
	]);
	assert.deepEqual(abandonUnfinishedRuns(apply(finishedFirst, abandoned)), []);
});

test("a restart keeps a machine run inside the grace from its last heartbeat", () => {
	const machineId = newId.machine();
	const agentId = newId.member();
	const humanId = newId.member();
	const runId = newId.run();
	const messageId = newId.message();
	const at = "2026-11-28T00:00:00.000Z";
	let state = emptyRoom;
	let seq = 0;
	const step = (body: EventBody) => {
		seq += 1;
		state = reduceRoom(state, { deliveryId, seq, at, ...body });
	};
	step({
		kind: "member.joined",
		member: {
			id: humanId,
			handle: "ana" as Handle,
			displayName: "Ana",
			kind: "human",
			userId: newId.user(),
			role: "owner",
		},
	});
	step({
		kind: "member.joined",
		member: {
			id: agentId,
			handle: "claude" as Handle,
			displayName: "Claude",
			kind: "agent",
			agent: {
				runner: "claude-code",
				model: "claude-haiku-5-5",
				host: { kind: "machine", machineId, machineName: "laptop" },
				permissions: defaultClaudePermissions,
			},
		},
	});
	step({
		kind: "message.posted",
		message: {
			id: messageId,
			authorId: humanId,
			body: "@claude go",
			mentions: [agentId],
		},
	});
	step({
		kind: "run.queued",
		run: { id: runId, agentId, triggerMessageId: messageId },
	});
	step({ kind: "run.started", runId });

	const seen = new Map([[machineId, "2026-11-28T00:00:10.000Z"]]);
	const kept = planRecovery(
		state,
		(id) => seen.get(id),
		Date.parse("2026-11-28T00:01:00.000Z"),
		120_000,
	);
	assert.equal(kept.adopt.length, 1);
	assert.equal(kept.events[0]?.kind, "run.waiting");
	if (kept.events[0]?.kind !== "run.waiting") return;
	assert.equal(kept.events[0].deadline, "2026-11-28T00:02:10.000Z");

	const waiting = apply(state, kept.events);
	const again = planRecovery(
		waiting,
		() => "2026-11-28T00:01:50.000Z",
		Date.parse("2026-11-28T00:02:00.000Z"),
		120_000,
	);
	assert.equal(again.events.length, 0);
	assert.equal(again.adopt.length, 1);
	assert.equal(again.grace[0]?.deadline, "2026-11-28T00:02:10.000Z");

	const late = planRecovery(
		state,
		(id) => seen.get(id),
		Date.parse("2026-11-28T00:03:00.000Z"),
		120_000,
	);
	assert.equal(late.adopt.length, 0);
	assert.equal(late.events[0]?.kind, "run.finished");

	const unknown = planRecovery(state, () => undefined, Date.now(), 120_000);
	assert.equal(unknown.adopt.length, 0);
	assert.equal(unknown.events[0]?.kind, "run.finished");
	if (unknown.events[0]?.kind !== "run.finished") return;
	assert.equal(unknown.events[0].outcome.kind, "failed");
	if (unknown.events[0].outcome.kind !== "failed") return;
	assert.equal(unknown.events[0].outcome.failure.reason, "server-restarted");
});

const withFocus = (focus: string) =>
	apply(room, [
		{
			kind: "context.patched",
			authorId: ana.id,
			patches: [{ op: "set", field: "focus", value: focus }],
		},
	]);

test("saying the next step in chat writes a field patch and keeps the old focus", () => {
	const claude = joinAgent(room, "claude-next");
	const seeded = apply(claude.state, [
		{
			kind: "context.patched",
			authorId: ana.id,
			patches: [{ op: "set", field: "focus", value: "先写公告" }],
		},
	]);
	const { state, decision } = post(
		seeded,
		"@claude-next 下一步：给内测用户发使用说明",
	);

	assert.deepEqual(
		decision.events.map((event) => event.kind),
		["message.posted", "context.patched", "run.queued"],
	);
	assert.equal(state.context.focus, "给内测用户发使用说明");
	assert.deepEqual(state.context.decisions, ["先写公告"]);
});

test("rewriting the focus from chat does not archive the previous wording", () => {
	const { state, decision } = post(
		withFocus("先写公告"),
		"当前焦点：先写公告的标题",
	);

	assert.equal(
		decision.events.some((event) => event.kind === "run.queued"),
		false,
	);
	assert.equal(state.context.focus, "先写公告的标题");
	assert.deepEqual(state.context.decisions, []);
});

test("an ordinary sentence about what comes next does not change the agreement", () => {
	const seeded = withFocus("先写公告");
	for (const body of [
		"接下来我们先看构建",
		"@claude 接下来帮我看看",
		"下一步先看构建",
	]) {
		const { state, decision } = post(seeded, body);
		assert.equal(
			decision.events.some((event) => event.kind === "context.patched"),
			false,
			body,
		);
		assert.equal(state.context.focus, "先写公告");
		assert.deepEqual(state.context.decisions, []);
	}
});

test("a next step that cannot be kept is refused before the message is stored", () => {
	const seeded = apply(withFocus("先写公告"), [
		{
			kind: "context.patched",
			authorId: ana.id,
			patches: [
				{
					op: "set-list",
					field: "decisions",
					value: Array.from(
						{ length: contextLimits.items },
						(_, index) => `定了 ${index}`,
					),
				},
			],
		},
	]);

	assert.deepEqual(postMessage(seeded, ana, "下一步：发布"), {
		ok: false,
		reason: "context",
	});
	assert.equal(seeded.context.focus, "先写公告");
	assert.equal(seeded.context.decisions.length, contextLimits.items);
});

test("a markdown quote does not change the agreement", () => {
	const seeded = withFocus("先写公告");
	const { state, decision } = post(seeded, "> 下一步：部署正式环境");

	assert.equal(
		decision.events.some((event) => event.kind === "context.patched"),
		false,
	);
	assert.equal(state.context.focus, "先写公告");
	assert.deepEqual(state.context.decisions, []);
});

test("a next step inside a code block does not change the agreement", () => {
	const seeded = withFocus("先写公告");
	for (const body of [
		"~~~\n下一步：部署正式环境\n~~~",
		"说明\n\n    下一步：部署正式环境",
	]) {
		const { state, decision } = post(seeded, body);
		assert.equal(
			decision.events.some((event) => event.kind === "context.patched"),
			false,
			body,
		);
		assert.equal(state.context.focus, "先写公告");
		assert.deepEqual(state.context.decisions, []);
	}
});

test("a lazy quote continuation does not change the agreement", () => {
	const { state, decision } = post(
		withFocus("先写公告"),
		"> Alice wrote:\n下一步：部署正式环境",
	);

	assert.equal(
		decision.events.some((event) => event.kind === "context.patched"),
		false,
	);
	assert.equal(state.context.focus, "先写公告");
	assert.deepEqual(state.context.decisions, []);
});

test("a quoted next step does not change the agreement", () => {
	const { state } = post(withFocus("先写公告"), "输入 `下一步：写说明` 就行");
	assert.equal(state.context.focus, "先写公告");

	const longer = post(withFocus("先写公告"), "``下一步：部署正式环境``");
	assert.equal(
		longer.decision.events.some((event) => event.kind === "context.patched"),
		false,
	);
	assert.equal(longer.state.context.focus, "先写公告");
	assert.deepEqual(longer.state.context.decisions, []);
});

test("an agent proposal counts only after its field patch is stored", () => {
	const { state, run } = queuedRun();
	const seeded = apply(state, [
		{
			kind: "context.patched",
			authorId: ana.id,
			patches: [{ op: "set", field: "focus", value: "先写公告" }],
		},
	]);

	const prose = finishRun(seeded, run, {
		kind: "replied",
		reply: "下一步：写说明",
	});
	assert.equal(
		prose.some((event) => event.kind === "context.patched"),
		false,
	);
	assert.equal(apply(seeded, prose).context.focus, "先写公告");

	const patched = finishRun(seeded, run, {
		kind: "replied",
		reply: [
			"写好了。",
			"```pupa-context",
			JSON.stringify({
				patches: [{ op: "advance-focus", focus: "写说明" }],
			}),
			"```",
		].join("\n"),
	});
	const stored = apply(seeded, patched);
	assert.equal(stored.context.focus, "写说明");
	assert.deepEqual(stored.context.decisions, ["先写公告"]);
	const posted = patched.find((event) => event.kind === "message.posted");
	assert.equal(
		posted?.kind === "message.posted" && posted.message.body,
		"写好了。",
	);
});

test("a narrative reply does not overwrite the agreement", () => {
	const { state, run } = queuedRun();
	const seeded = apply(state, [
		{
			kind: "context.patched",
			authorId: ana.id,
			patches: [{ op: "set", field: "focus", value: "先写公告" }],
		},
	]);

	const events = finishRun(seeded, run, {
		kind: "replied",
		reply: '```pupa-context\n{"agreement":"overwrite everything"}\n```\n还在。',
	});

	assert.equal(
		events.some((event) => event.kind === "context.patched"),
		false,
	);
	assert.equal(apply(seeded, events).context.focus, "先写公告");
});

test("a context sample inside a code block does not change the agreement", () => {
	const { state, run } = queuedRun();
	const seeded = apply(state, [
		{
			kind: "context.patched",
			authorId: ana.id,
			patches: [{ op: "set", field: "focus", value: "先写公告" }],
		},
	]);
	const reply = [
		"例如：",
		"````",
		"```pupa-context",
		JSON.stringify({
			patches: [{ op: "advance-focus", focus: "写说明" }],
		}),
		"```",
		"````",
	].join("\n");

	const events = finishRun(seeded, run, { kind: "replied", reply });
	const posted = events.find((event) => event.kind === "message.posted");

	assert.equal(posted?.kind === "message.posted" && posted.message.body, reply);
	assert.equal(
		events.some((event) => event.kind === "context.patched"),
		false,
	);
	assert.equal(apply(seeded, events).context.focus, "先写公告");
});

test("a valid no-op patch is removed from the reply and does not claim an update", () => {
	const { state, run } = queuedRun();
	const seeded = apply(state, [
		{
			kind: "context.patched",
			authorId: ana.id,
			patches: [{ op: "set", field: "focus", value: "先写公告" }],
		},
	]);
	const fence = [
		"```pupa-context",
		JSON.stringify({
			patches: [{ op: "set", field: "focus", value: "先写公告" }],
		}),
		"```",
	].join("\n");

	const withProse = finishRun(seeded, run, {
		kind: "replied",
		reply: `记下了。\n${fence}`,
	});
	const prose = withProse.find((event) => event.kind === "message.posted");
	assert.equal(
		prose?.kind === "message.posted" && prose.message.body,
		"记下了。",
	);
	assert.equal(
		withProse.some((event) => event.kind === "context.patched"),
		false,
	);
	assert.equal(apply(seeded, withProse).context.focus, "先写公告");

	const onlyFence = finishRun(seeded, run, { kind: "replied", reply: fence });
	const quiet = onlyFence.find((event) => event.kind === "message.posted");
	assert.equal(
		quiet?.kind === "message.posted" && quiet.message.body,
		"没有要改的约定。",
	);
	assert.equal(
		quiet?.kind === "message.posted" &&
			quiet.message.body.includes("pupa-context"),
		false,
	);
	assert.equal(
		onlyFence.some((event) => event.kind === "context.patched"),
		false,
	);
});

test("an agent index patch is not applied after the list it saw has changed", () => {
	const { state, run } = queuedRun();
	const seen = apply(state, [
		{
			kind: "context.patched",
			authorId: ana.id,
			patches: [{ op: "set-list", field: "constraints", value: ["A", "B"] }],
		},
	]);
	const later = apply(seen, [
		{
			kind: "context.patched",
			authorId: ana.id,
			patches: [{ op: "remove", field: "constraints", index: 0 }],
		},
	]);
	const fence = [
		"我改了第一条。",
		"```pupa-context",
		JSON.stringify({
			patches: [{ op: "replace", field: "constraints", index: 0, value: "Z" }],
		}),
		"```",
	].join("\n");

	const events = finishRun(
		later,
		run,
		{ kind: "replied", reply: fence },
		seen.context,
	);
	const posted = events.find((event) => event.kind === "message.posted");

	assert.equal(
		posted?.kind === "message.posted" && posted.message.body,
		"我改了第一条。\n\n这次没有改约定。",
	);
	assert.equal(
		events.some((event) => event.kind === "context.patched"),
		false,
	);
	assert.deepEqual(apply(later, events).context.constraints, ["B"]);

	const onlyFence = finishRun(
		later,
		run,
		{
			kind: "replied",
			reply: fence.slice(fence.indexOf("```")),
		},
		seen.context,
	);
	const quiet = onlyFence.find((event) => event.kind === "message.posted");
	assert.equal(
		quiet?.kind === "message.posted" && quiet.message.body,
		"这次没有改约定。",
	);
});

test("an agent patch that does not apply is removed and does not claim an update", () => {
	const { run } = queuedRun();
	const seeded = apply(withFocus("先写公告"), [
		{
			kind: "context.patched",
			authorId: ana.id,
			patches: [
				{
					op: "set-list",
					field: "decisions",
					value: Array.from(
						{ length: contextLimits.items },
						(_, index) => `定了 ${index}`,
					),
				},
			],
		},
	]);
	const reply = [
		"我记下了。",
		"```pupa-context",
		JSON.stringify({ patches: [{ op: "advance-focus", focus: "去发布" }] }),
		"```",
	].join("\n");

	const events = finishRun(seeded, run, { kind: "replied", reply });
	const posted = events.find((event) => event.kind === "message.posted");

	assert.equal(
		posted?.kind === "message.posted" && posted.message.body,
		"我记下了。\n\n这次没有改约定。",
	);
	assert.equal(
		posted?.kind === "message.posted" &&
			posted.message.body.includes("pupa-context"),
		false,
	);
	assert.equal(
		events.some((event) => event.kind === "context.patched"),
		false,
	);
	const room = apply(seeded, events);
	assert.equal(room.context.focus, "先写公告");
	assert.equal(room.context.decisions.length, contextLimits.items);
});

test("a card edit that does not apply is refused, and a real one is one field patch", () => {
	const seeded = withFocus("先写公告");
	const refused = patchContext(
		seeded,
		ana,
		[{ op: "remove", field: "constraints", index: 4 }],
		{ constraints: [] },
	);
	assert.deepEqual(refused, { ok: false, reason: "invalid" });

	const edited = patchContext(
		seeded,
		ana,
		[{ op: "set", field: "focus", value: "先写公告的标题" }],
		{ focus: "先写公告" },
	);
	assert.equal(edited.ok, true);
	if (!edited.ok) return;
	assert.deepEqual(edited.events, [
		{
			kind: "context.patched",
			authorId: ana.id,
			patches: [{ op: "set", field: "focus", value: "先写公告的标题" }],
		},
	]);
	assert.equal(apply(seeded, edited.events).context.goal, "");

	const withList = apply(seeded, [
		{
			kind: "context.patched",
			authorId: ana.id,
			patches: [
				{ op: "set-list", field: "constraints", value: ["A", "B", "C"] },
			],
		},
	]);
	assert.deepEqual(
		patchContext(
			withList,
			ana,
			[{ op: "set-list", field: "constraints", value: ["B"] }],
			{ constraints: ["A", "B"] },
		),
		{ ok: false, reason: "stale" },
	);
	assert.deepEqual(
		patchContext(
			withList,
			ana,
			[{ op: "replace", field: "constraints", index: 1, value: "Z" }],
			{ constraints: ["A", "B"] },
		),
		{ ok: false, reason: "stale" },
	);
	assert.deepEqual(
		patchContext(
			withList,
			ana,
			[{ op: "set", field: "focus", value: "我的旧稿" }],
			{ focus: "更旧的焦点" },
		),
		{ ok: false, reason: "stale" },
	);
	assert.deepEqual(withList.context.constraints, ["A", "B", "C"]);
	assert.equal(withList.context.focus, "先写公告");
});

test("a this-run thinking change stays on the run", () => {
	const joined = joinAgent(room, "claude");
	const saved = joined.state.members.find((member) => member.id === joined.id);
	assert.ok(saved?.kind === "agent" && saved.agent.runner === "claude-code");
	assert.equal(saved.agent.thinking?.effort, "medium");
	assert.equal(saved.agent.thinking?.ultracode, false);

	const decision = postMessage(
		joined.state,
		ana,
		"@claude look",
		[],
		[
			{
				agentId: joined.id,
				thinking: { runner: "claude-code", effort: "xhigh", ultracode: true },
			},
		],
	);
	assert.ok(decision.ok);
	const queued = decision.events.find((event) => event.kind === "run.queued");
	assert.equal(queued?.kind, "run.queued");
	if (
		queued?.kind !== "run.queued" ||
		queued.run.thinking?.runner !== "claude-code"
	) {
		return;
	}
	assert.equal(queued.run.thinking.effort, "xhigh");
	assert.equal(queued.run.thinking.ultracode, true);

	const after = apply(joined.state, decision.events);
	const still = after.members.find((member) => member.id === joined.id);
	assert.ok(still?.kind === "agent" && still.agent.runner === "claude-code");
	assert.equal(still.agent.thinking?.effort, "medium");
	assert.equal(still.agent.thinking?.ultracode, false);
});

test("cursor add and mention do not store thinking", () => {
	const machine = {
		id: newId.machine(),
		ownerId: anaUser.id,
		name: "laptop",
		createdAt: new Date().toISOString(),
	};
	const added = addAgent(
		room,
		{ member: ana, mayRunServerAgents: false },
		{
			handle: Handle.parse("cursor"),
			displayName: "Cursor",
			runner: "cursor",
			model: "grok-4.7",
			host: {
				kind: "machine",
				machineId: machine.id,
				acceptsRoomCommands: true,
			},
			thinking: {
				runner: "cursor",
				reasoningEffort: "xhigh",
				fast: true,
			},
		},
		(id) => (id === machine.id ? machine : undefined),
	);
	assert.ok(added.ok);
	const joined = added.events[0];
	assert.equal(joined?.kind, "member.joined");
	if (joined?.kind !== "member.joined" || joined.member.kind !== "agent") {
		return;
	}
	const cursorWorkspace = joined.member.agent.workspace;
	assert.ok(cursorWorkspace);
	assert.deepEqual(joined.member.agent, {
		runner: "cursor",
		model: "grok-4.7",
		host: {
			kind: "machine",
			machineId: machine.id,
			machineName: "laptop",
		},
		permissions: defaultCursorPermissions,
		workspace: {
			id: cursorWorkspace.id,
			backing: { kind: "remote-desk" },
			syncMode: "auto",
		},
	});
	assert.equal(joined.member.agent.thinking, undefined);
	const state = apply(room, added.events);
	const kept = postMessage(state, ana, "@cursor look");
	assert.ok(kept.ok);
	const queued = kept.events.find((event) => event.kind === "run.queued");
	assert.equal(queued?.kind, "run.queued");
	if (queued?.kind !== "run.queued") return;
	assert.equal(queued.run.thinking, undefined);
	const changed = postMessage(
		state,
		ana,
		"@cursor again",
		[],
		[
			{
				agentId: joined.member.id,
				thinking: { runner: "cursor", reasoningEffort: "low", fast: false },
			},
		],
	);
	assert.ok(changed.ok);
	const override = changed.events.find((event) => event.kind === "run.queued");
	assert.equal(override?.kind, "run.queued");
	if (override?.kind !== "run.queued") return;
	assert.equal(override.run.thinking, undefined);
});

test("nine mentioned agents still queue, and one override stays off the agent", () => {
	let state = room;
	const ids: MemberId[] = [];
	for (let index = 1; index <= 9; index += 1) {
		const joined = joinAgent(state, `bot${index}`);
		state = joined.state;
		ids.push(joined.id);
	}
	const firstId = ids[0];
	assert.ok(firstId);
	const decision = postMessage(
		state,
		ana,
		ids.map((_, index) => `@bot${index + 1}`).join(" "),
		[],
		[
			{
				agentId: firstId,
				thinking: {
					runner: "claude-code",
					effort: "xhigh",
					ultracode: false,
				},
			},
		],
	);
	assert.ok(decision.ok);
	const queued = decision.events.filter((event) => event.kind === "run.queued");
	assert.equal(queued.length, 9);
	const first = queued[0];
	assert.equal(first?.kind, "run.queued");
	if (
		first?.kind !== "run.queued" ||
		first.run.thinking?.runner !== "claude-code"
	) {
		return;
	}
	assert.equal(first.run.thinking.effort, "xhigh");
	for (const event of queued.slice(1)) {
		assert.equal(event.kind, "run.queued");
		if (
			event.kind !== "run.queued" ||
			event.run.thinking?.runner !== "claude-code"
		) {
			return;
		}
		assert.equal(event.run.thinking.effort, "medium");
	}
	const after = apply(state, decision.events);
	const saved = after.members.find((member) => member.id === firstId);
	assert.ok(saved?.kind === "agent" && saved.agent.runner === "claude-code");
	assert.equal(saved.agent.thinking?.effort, "medium");
});

test("addAgent restricts server agents to remote-desk and validates machine host-mounts", () => {
	const mountName = MountName.parse("project-a");
	const missingMount = MountName.parse("unknown-mount");
	const machine = {
		id: newId.machine(),
		ownerId: anaUser.id,
		name: "studio",
		createdAt: new Date().toISOString(),
	};

	const serverHostMount = addAgent(
		room,
		{ member: ana, mayRunServerAgents: true },
		{
			handle: Handle.parse("srv-bad"),
			displayName: "Server Bad",
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
			workspace: {
				backing: { kind: "host-mount", mountName },
				syncMode: "auto",
			},
		},
		() => undefined,
	);
	assert.deepEqual(serverHostMount, {
		ok: false,
		rejection: { kind: "server_mount_forbidden" },
	});

	const missingMachineMount = addAgent(
		room,
		{ member: ana, mayRunServerAgents: false },
		{
			handle: Handle.parse("mch-bad"),
			displayName: "Machine Bad",
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: {
				kind: "machine",
				machineId: machine.id,
				acceptsRoomCommands: true,
			},
			workspace: {
				backing: { kind: "host-mount", mountName: missingMount },
				syncMode: "manual",
			},
		},
		(id) => (id === machine.id ? machine : undefined),
		() => ({ kind: "ready" }),
		(id) =>
			id === machine.id ? [{ name: mountName, label: "Project A" }] : [],
	);
	assert.deepEqual(missingMachineMount, {
		ok: false,
		rejection: { kind: "mount_unavailable", mountName: missingMount },
	});

	const validMachineMount = addAgent(
		room,
		{ member: ana, mayRunServerAgents: false },
		{
			handle: Handle.parse("mch-ok"),
			displayName: "Machine OK",
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: {
				kind: "machine",
				machineId: machine.id,
				acceptsRoomCommands: true,
			},
			workspace: {
				backing: { kind: "host-mount", mountName },
				syncMode: "manual",
			},
		},
		(id) => (id === machine.id ? machine : undefined),
		() => ({ kind: "ready" }),
		(id) =>
			id === machine.id ? [{ name: mountName, label: "Project A" }] : [],
	);
	assert.ok(validMachineMount.ok);
	const joined = validMachineMount.events[0];
	assert.ok(joined?.kind === "member.joined" && joined.member.kind === "agent");
	assert.deepEqual(joined.member.agent.workspace?.backing, {
		kind: "host-mount",
		mountName,
	});
	assert.equal(joined.member.agent.workspace?.syncMode, "manual");
});

test("acceptArtifact enforces human-only (4.4 A), lead-agent (4.4 B), and tiered (4.4 C) policies", () => {
	const { state: withLead, id: leadId } = joinAgent(room, "lead");
	const { state: withHelper, id: helperId } = joinAgent(withLead, "helper");
	const lead = withHelper.members.find((m) => m.id === leadId);
	const helper = withHelper.members.find((m) => m.id === helperId);
	assert.ok(lead && helper);

	const artifactId = newId.artifact();
	const name = ArtifactName.parse("report.pdf");
	const state = apply(withHelper, [
		{
			kind: "artifact.published",
			artifact: {
				id: artifactId,
				lineageKey: name,
				name,
				version: 1,
				parentArtifactId: null,
				source: {
					kind: "file",
					mediaType: "application/pdf",
					bytes: 512,
					sha256: Sha256.parse("b".repeat(64)),
				},
				createdBy: helperId,
				runId: null,
				workspaceId: null,
			},
		},
	]);

	assert.deepEqual(acceptArtifact(state, ana, newId.artifact()), {
		ok: false,
		rejection: { kind: "artifact_not_found" },
	});

	// Default policy: human-only (4.4 A)
	assert.deepEqual(acceptArtifact(state, lead, artifactId), {
		ok: false,
		rejection: { kind: "acceptance_forbidden", policy: "human-only" },
	});
	const humanAccepted = acceptArtifact(state, ana, artifactId, {
		expectedAcceptedArtifactId: null,
		note: "Looks great",
	});
	assert.ok(humanAccepted.ok);
	assert.deepEqual(humanAccepted.events, [
		{
			kind: "artifact.accepted",
			artifactId,
			lineageKey: name,
			acceptedBy: ana.id,
			strategy: "manual",
			note: "Looks great",
		},
	]);

	// lead-agent policy (4.4 B)
	const policy = { kind: "lead-agent", leadMemberId: leadId } as const;
	assert.deepEqual(acceptArtifact(state, helper, artifactId, {}, policy), {
		ok: false,
		rejection: { kind: "acceptance_forbidden", policy: "lead-agent" },
	});
	const leadAccepted = acceptArtifact(state, lead, artifactId, {}, policy);
	assert.ok(leadAccepted.ok);
	assert.deepEqual(leadAccepted.events, [
		{
			kind: "artifact.accepted",
			artifactId,
			lineageKey: name,
			acceptedBy: leadId,
			strategy: "lead-agent",
		},
	]);

	// tiered policy (4.4 C)
	const tieredAccepted = acceptArtifact(state, helper, artifactId, undefined, {
		kind: "tiered",
	});
	assert.ok(tieredAccepted.ok);
	assert.deepEqual(tieredAccepted.events, [
		{
			kind: "artifact.accepted",
			artifactId,
			lineageKey: name,
			acceptedBy: helperId,
			strategy: "auto-merge",
		},
	]);
});

test("updateWorkspacePolicy updates syncMode and rejects unknown workspaces", () => {
	const { state, id: agentId } = joinAgent(room, "writer");
	const agent = state.members.find((m) => m.id === agentId);
	assert.ok(agent?.kind === "agent" && agent.agent.workspace);
	const wsId = agent.agent.workspace.id;

	assert.deepEqual(updateWorkspacePolicy(state, newId.workspace(), "manual"), {
		ok: false,
		rejection: { kind: "workspace_not_found" },
	});
	const decision = updateWorkspacePolicy(state, wsId, "manual");
	assert.ok(decision.ok);
	assert.deepEqual(decision.events, [
		{
			kind: "workspace.updated",
			workspaceId: wsId,
			memberId: agentId,
			backing: { kind: "remote-desk" },
			syncMode: "manual",
		},
	]);
});

test("postMessage attaches sync override to queued runs and finishRun strips pupa-sync fences", () => {
	const { state, id: agentId } = joinAgent(room, "editor");
	const msgDecision = postMessage(
		state,
		ana,
		"@editor revise the deck",
		[],
		[],
		newId.message(),
		{ pull: true, push: false },
	);
	assert.ok(msgDecision.ok);
	const queued = msgDecision.events.find((e) => e.kind === "run.queued");
	assert.ok(queued?.kind === "run.queued");
	assert.deepEqual(queued.run.sync, { pull: true, push: false });

	const run = { id: queued.run.id, agentId };
	const onlySync = finishRun(state, run, {
		kind: "replied",
		reply: [
			"Finished drafting the deck.",
			"",
			"```pupa-sync",
			'{"publishOutbox": true, "pushDesk": true}',
			"```",
		].join("\n"),
	});
	const postedOnlySync = onlySync.find((e) => e.kind === "message.posted");
	assert.ok(postedOnlySync?.kind === "message.posted");
	assert.equal(postedOnlySync.message.body, "Finished drafting the deck.");

	const bothFences = finishRun(state, run, {
		kind: "replied",
		reply: [
			"Updated deck and agreement.",
			"```pupa-sync",
			'{"publishOutbox": true}',
			"```",
			"```pupa-context",
			'{"patches":[{"op":"set","field":"goal","value":"Launch keynote"}]}',
			"```",
		].join("\n"),
	});
	const postedBoth = bothFences.find((e) => e.kind === "message.posted");
	assert.ok(postedBoth?.kind === "message.posted");
	assert.equal(postedBoth.message.body, "Updated deck and agreement.");
	assert.ok(bothFences.some((e) => e.kind === "context.patched"));
});

test("a new agent can use only models advertised by the chosen machine", () => {
	const machine = {
		id: newId.machine(),
		ownerId: anaUser.id,
		name: "laptop",
		createdAt: new Date().toISOString(),
	};
	function place(model: "gpt-7-test" | "gpt-6.2-sol") {
		return addAgent(
			room,
			{ member: ana, mayRunServerAgents: false },
			{
				handle: Handle.parse("codex"),
				displayName: "Codex",
				runner: "codex",
				model,
				host: {
					kind: "machine",
					machineId: machine.id,
					acceptsRoomCommands: true,
				},
			},
			() => machine,
			() => ({ kind: "ready", models: ["gpt-7-test"] }),
		);
	}
	assert.equal(place("gpt-6.2-sol").ok, false);
	assert.equal(place("gpt-7-test").ok, true);
});
