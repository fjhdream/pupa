import assert from "node:assert/strict";
import { test } from "node:test";
import { Handle, type Member } from "../../packages/contract/src/events.ts";
import { newId } from "../../packages/contract/src/ids.ts";
import { defaultClaudePermissions } from "../../packages/contract/src/permissions.ts";
import { firstMentionBlock } from "./mention-block.ts";

const human = (handle: string): Member => ({
	id: newId.member(),
	kind: "human",
	handle: Handle.parse(handle),
	displayName: handle,
	userId: newId.user(),
	role: "member",
});

const agent = (handle: string): Member => ({
	id: newId.member(),
	kind: "agent",
	handle: Handle.parse(handle),
	displayName: handle,
	agent: {
		runner: "claude-code",
		model: "claude-haiku-5-5",
		host: {
			kind: "machine",
			machineId: newId.machine(),
			machineName: "笔记本",
		},
		permissions: defaultClaudePermissions,
	},
});

test("the room's blocked agents stop a draft that mentions one of them", () => {
	const ana = human("ana");
	const claude = agent("claude");
	const members = [ana, claude];
	assert.equal(
		firstMentionBlock(
			"@claude 看一下",
			members,
			new Map([[claude.id, { hint: "正在检查。" }]]),
		),
		"正在检查。",
	);
	assert.equal(firstMentionBlock("@ana", members, new Map()), null);
});
