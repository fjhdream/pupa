import assert from "node:assert/strict";
import { test } from "node:test";
import { Handle, type Member } from "../../packages/contract/src/events.ts";
import { newId } from "../../packages/contract/src/ids.ts";
import { defaultClaudePermissions } from "../../packages/contract/src/permissions.ts";
import type { Admission } from "../../packages/contract/src/programs.ts";
import { mentionBlock } from "./mention-block.ts";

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

test("a mention is blocked whenever the agent it names is not ready", () => {
	const ana = human("ana");
	const ready = agent("ready");
	const laptop = { machineName: "笔记本", runner: "codex" } as const;
	const notReady = [
		{ kind: "revoked", ...laptop, hint: "「旧电脑」已经撤销。" },
		{ kind: "offline", ...laptop, hint: "「笔记本」还没连上。" },
		{ kind: "checking", ...laptop, hint: "正在检查「笔记本」上的 Codex。" },
		{ kind: "not-ready", ...laptop, hint: "Codex 还没登录。" },
	] as const satisfies readonly Admission[];
	const blocked = notReady.map((admission, index) => ({
		member: agent(`agent-${index}`),
		admission,
	}));
	const members = [ana, ready, ...blocked.map(({ member }) => member)];
	const admissions = new Map<string, Admission>([
		[ready.id, { kind: "ready" }],
		...blocked.map(({ member, admission }) => [member.id, admission] as const),
	]);

	for (const { member, admission } of blocked) {
		assert.equal(
			mentionBlock(members, `@ana @ready @${member.handle} 看一下`, admissions),
			admission.hint,
		);
	}
	assert.equal(mentionBlock(members, "@ana @ready 看一下", admissions), null);
	assert.equal(mentionBlock(members, "agent-0 看一下", admissions), null);
});
