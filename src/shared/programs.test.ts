import assert from "node:assert/strict";
import { test } from "node:test";
import { Handle, type Member } from "./events.ts";
import { newId } from "./ids.ts";
import {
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

const agent = (
	handle: string,
	runner: "claude-code" | "codex" = "claude-code",
): Member => ({
	id: newId.member(),
	kind: "agent",
	handle: Handle.parse(handle),
	displayName: handle,
	agent:
		runner === "claude-code"
			? {
					runner,
					model: "claude-haiku-5-5",
					host: {
						kind: "machine",
						machineId: newId.machine(),
						machineName: "笔记本",
					},
				}
			: {
					runner,
					model: "gpt-6.2-sol",
					host: {
						kind: "machine",
						machineId: newId.machine(),
						machineName: "笔记本",
					},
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

test("a mention is blocked only when that agent is still being checked or is not ready", () => {
	const ana = human("ana");
	const claude = agent("claude");
	const codex = agent("codex", "codex");
	assert.ok(claude.kind === "agent" && codex.kind === "agent");
	const members = [ana, claude, codex];
	const hint = mentionBlock(members, "@ana @claude @codex", (member) =>
		member.id === codex.id
			? { kind: "not-ready", hint: "Codex 还没登录。" }
			: { kind: "ready" },
	);
	assert.equal(hint, "Codex 还没登录。");
	assert.equal(
		mentionBlock(members, "@claude", () => ({ kind: "offline", hint: "离线" })),
		null,
	);
	assert.equal(
		firstMentionBlock(
			"@claude 看一下",
			members,
			new Map([[claude.id, "正在检查。"]]),
		),
		"正在检查。",
	);
	assert.equal(firstMentionBlock("@ana", members, new Map()), null);
});
