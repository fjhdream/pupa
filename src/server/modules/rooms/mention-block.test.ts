import assert from "node:assert/strict";
import { test } from "node:test";
import {
	Handle,
	type Member,
} from "../../../../packages/contract/src/events.ts";
import { newId } from "../../../../packages/contract/src/ids.ts";
import { imageSentences } from "../../../../packages/contract/src/images.ts";
import {
	defaultAntigravityPermissions,
	defaultClaudePermissions,
} from "../../../../packages/contract/src/permissions.ts";
import type { Admission } from "../../../../packages/contract/src/programs.ts";
import { version } from "../../../../packages/contract/src/version.ts";
import { imageMentionBlock, mentionBlock } from "./mention-block.ts";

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

test("imageMentionBlock enforces per-runner modalities and machine contract versions", () => {
	const agyClaude: Member = {
		id: newId.member(),
		kind: "agent",
		handle: Handle.parse("agy"),
		displayName: "Antigravity",
		agent: {
			runner: "antigravity",
			model: "claude-sonnet-5-5",
			host: {
				kind: "machine",
				machineId: newId.machine(),
				machineName: "笔记本",
			},
			permissions: defaultAntigravityPermissions,
			thinking: { runner: "antigravity", effort: null },
		},
	};
	const agyGemini: Member = {
		id: newId.member(),
		kind: "agent",
		handle: Handle.parse("gem"),
		displayName: "Gemini",
		agent: {
			runner: "antigravity",
			model: "gemini-4-hydrogen",
			host: {
				kind: "machine",
				machineId: newId.machine(),
				machineName: "笔记本",
			},
			permissions: defaultAntigravityPermissions,
			thinking: { runner: "antigravity", effort: null },
		},
	};
	const claude = agent("claude");

	// Antigravity requires machine >= 2.2.0 even for images
	assert.equal(
		imageMentionBlock(
			[agyClaude],
			"@agy 看图",
			new Map(),
			() => version("2.1.0"),
			["image/png"],
		),
		imageSentences.machineMultimodal("笔记本"),
	);
	assert.equal(
		imageMentionBlock(
			[agyClaude],
			"@agy 看图",
			new Map(),
			() => version("2.2.0"),
			["image/png", "video/mp4", "application/pdf", "text/markdown"],
		),
		null,
	);
	// Claude on Antigravity rejects audio, while Gemini accepts all 5 modalities
	assert.equal(
		imageMentionBlock(
			[agyClaude],
			"@agy 听音频",
			new Map(),
			() => version("2.2.0"),
			["audio/wav"],
		),
		imageSentences.modality("Antigravity", "audio"),
	);
	assert.equal(
		imageMentionBlock(
			[agyGemini],
			"@gem 听音频",
			new Map(),
			() => version("2.2.0"),
			["image/png", "application/pdf", "audio/wav", "video/mp4", "text/plain"],
		),
		null,
	);
	// Claude Code on 2.1.0 still accepts images, but requires 2.2.0 for PDF/text
	assert.equal(
		imageMentionBlock(
			[claude],
			"@claude 看图",
			new Map(),
			() => version("2.1.0"),
			["image/png"],
		),
		null,
	);
	assert.equal(
		imageMentionBlock(
			[claude],
			"@claude 看文档",
			new Map(),
			() => version("2.1.0"),
			["application/pdf"],
		),
		imageSentences.machineMultimodal("笔记本"),
	);
	assert.equal(
		imageMentionBlock(
			[claude],
			"@claude 看视频",
			new Map(),
			() => version("2.2.0"),
			["video/mp4"],
		),
		imageSentences.modality("claude", "video"),
	);
	assert.equal(mentionBlock([agyClaude], "@agy 只写字", new Map()), null);
});
