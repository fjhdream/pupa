import assert from "node:assert/strict";
import { test } from "node:test";
import { type AgentHost, Handle, type Member } from "./events.ts";
import { newId } from "./ids.ts";
import { defaultClaudePermissions } from "./permissions.ts";
import { emptyRoom, invitePermission, type RoomState } from "./room.ts";
import { Email, type User } from "./web-api.ts";

const person = (
	mayRunServerAgents: boolean,
): User & { mayRunServerAgents: boolean } => ({
	id: newId.user(),
	email: Email.parse(`${newId.user()}@example.com`),
	displayName: "Someone",
	mayRunServerAgents,
});

const seat = (user: User, role: "owner" | "member"): Member => ({
	id: newId.member(),
	kind: "human",
	handle: Handle.parse(`p-${user.id.slice(-8)}`),
	displayName: user.displayName,
	userId: user.id,
	role,
});

const agentOn = (host: AgentHost): Member => ({
	id: newId.member(),
	kind: "agent",
	handle: Handle.parse(`a-${newId.member().slice(-8)}`),
	displayName: "Claude",
	agent: {
		runner: "claude-code",
		model: "claude-haiku-5-5",
		host,
		permissions: defaultClaudePermissions,
	},
});

const room = (...members: Member[]): RoomState => ({ ...emptyRoom, members });

const machine: AgentHost = {
	kind: "machine",
	machineId: newId.machine(),
	machineName: "Ben 的笔记本",
};

test("lets the owner invite while no agent runs on the server", () => {
	const ben = person(false);
	const state = room(seat(ben, "owner"), agentOn(machine));
	assert.deepEqual(invitePermission(state, ben), { kind: "allowed" });
});

test("keeps a plain member from inviting", () => {
	const carol = person(false);
	const state = room(seat(person(false), "owner"), seat(carol, "member"));
	assert.deepEqual(invitePermission(state, carol), { kind: "owner-only" });
	const stranger = person(false);
	assert.deepEqual(invitePermission(state, stranger), { kind: "owner-only" });
});

test("leaves inviting to those who may run server agents once an agent runs on the server", () => {
	const ben = person(false);
	const ana = person(true);
	const state = room(
		seat(ben, "owner"),
		seat(ana, "member"),
		agentOn({ kind: "server" }),
	);
	assert.deepEqual(invitePermission(state, ben), {
		kind: "admin-only",
		isOwner: true,
	});
	assert.deepEqual(invitePermission(state, ana), { kind: "allowed" });
});
