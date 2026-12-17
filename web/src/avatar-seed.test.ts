import assert from "node:assert/strict";
import { test } from "node:test";
import { type AgentMember, Handle } from "@pupa/contract/events.ts";
import { MemberId, UserId } from "@pupa/contract/ids.ts";
import { defaultClaudePermissions } from "@pupa/contract/permissions.ts";
import { avatarInk, avatarSeed } from "./avatar-seed.ts";

test("a person's v1 mark follows the user across rooms and renames", () => {
	const user = {
		kind: "human" as const,
		displayName: "许棠",
		userId: UserId.parse("usr_0123456789abcdef"),
	};
	const member = {
		...user,
		id: MemberId.parse("mem_0123456789abcdef"),
		displayName: "新名字",
	};
	const seed = avatarSeed(user);
	assert.ok(seed);
	assert.deepEqual(avatarSeed(member), seed);
	assert.equal(avatarInk(seed), "rust");
	assert.deepEqual(
		seed.map((value) => value * 2 ** 32),
		[
			1214846443, 755758937, 1808189373, 1011438788, 190442627, 2389028271,
			2025984877, 250681590, 2394690695, 1211752368, 4192993117, 2798522897,
			2720580633, 3172615678,
		],
	);
	assert.equal(avatarSeed({ ...user, userId: undefined }), undefined);
});

test("instances of the same agent use their own member IDs", () => {
	const agent: AgentMember = {
		kind: "agent",
		id: MemberId.parse("mem_0123456789abcdef"),
		displayName: "校对",
		handle: Handle.parse("proof"),
		agent: {
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
			permissions: defaultClaudePermissions,
		},
	};
	const seed = avatarSeed(agent);
	assert.ok(seed);
	assert.equal(avatarInk(seed), "umber");
	assert.deepEqual(
		avatarSeed({ ...agent, displayName: "改名", handle: Handle.parse("copy") }),
		seed,
	);
	assert.notDeepEqual(
		avatarSeed({ ...agent, id: MemberId.parse("mem_1123456789abcdef") }),
		seed,
	);
});
