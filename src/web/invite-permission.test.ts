import assert from "node:assert/strict";
import { test } from "node:test";
import { type AgentHost, Handle, type Member } from "../contract/events.ts";
import { newId } from "../contract/ids.ts";
import { defaultClaudePermissions } from "../contract/permissions.ts";
import { emptyRoom, type RoomState } from "../contract/room.ts";
import { Email, type User } from "../contract/web-api.ts";
import { invitePermission } from "./invite-permission.ts";

const person = (isAdmin: boolean): User => ({
	id: newId.user(),
	email: Email.parse(`${newId.user()}@example.com`),
	displayName: "Someone",
	isAdmin,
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
});

test("leaves inviting to an administrator once an agent runs on the server", () => {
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
