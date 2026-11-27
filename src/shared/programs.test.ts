import assert from "node:assert/strict";
import { test } from "node:test";
import { Handle, type Member } from "./events.ts";
import { newId } from "./ids.ts";
import { defaultClaudePermissions } from "./permissions.ts";
import {
	type Admission,
	admissionOf,
	firstMentionBlock,
	mentionBlock,
	programsFromReport,
	readyReport,
	statusFromProbe,
} from "./programs.ts";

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

test("a usable probe becomes ready, and any other probe keeps its hint", () => {
	assert.deepEqual(statusFromProbe(readyReport()["claude-code"]), {
		state: "ready",
		installed: true,
		loggedIn: true,
	});
	assert.deepEqual(
		statusFromProbe({
			installed: false,
			loggedIn: false,
			hint: "没有安装 Codex。",
		}),
		{
			state: "not-ready",
			installed: false,
			loggedIn: false,
			hint: "没有安装 Codex。",
		},
	);
	assert.equal(programsFromReport(readyReport()).cursor.state, "ready");
});

test("admission tells the person to connect, wait, fix that program, or replace the agent", () => {
	assert.deepEqual(
		admissionOf("笔记本", "claude-code", "online", {
			state: "ready",
			installed: true,
			loggedIn: true,
		}),
		{ kind: "ready" },
	);
	const offline = admissionOf("笔记本", "claude-code", "offline", {
		state: "ready",
		installed: true,
		loggedIn: true,
	});
	assert.equal(offline.kind, "offline");
	if (offline.kind === "offline") {
		assert.match(offline.hint, /「笔记本」还没连上/);
	}
	const revoked = admissionOf("旧电脑", "claude-code", "revoked", {
		state: "offline",
	});
	assert.equal(revoked.kind, "revoked");
	if (revoked.kind === "revoked") {
		assert.match(revoked.hint, /「旧电脑」已经撤销/);
		assert.match(revoked.hint, /别的机器/);
	}
	const checking = admissionOf("笔记本", "codex", "online", {
		state: "checking",
	});
	assert.equal(checking.kind, "checking");
	if (checking.kind === "checking") {
		assert.match(checking.hint, /正在检查「笔记本」上的 Codex/);
	}
	const blocked = admissionOf("笔记本", "cursor", "online", {
		state: "not-ready",
		installed: true,
		loggedIn: false,
		hint: "Cursor 还没登录。请在这台电脑上运行 agent login，然后再重新连接。",
	});
	assert.equal(blocked.kind, "not-ready");
	if (blocked.kind === "not-ready") {
		assert.match(blocked.hint, /Cursor 还不能用/);
		assert.match(blocked.hint, /agent login/);
	}
});

test("a mention is blocked whenever the agent it names is not ready", () => {
	const ana = human("ana");
	const ready = agent("ready");
	const notReady = [
		{ kind: "revoked", hint: "「旧电脑」已经撤销。" },
		{ kind: "offline", hint: "「笔记本」还没连上。" },
		{ kind: "checking", hint: "正在检查「笔记本」上的 Codex。" },
		{ kind: "not-ready", hint: "Codex 还没登录。" },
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
