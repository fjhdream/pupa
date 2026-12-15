import assert from "node:assert/strict";
import { test } from "node:test";
import { Handle, type Member } from "@pupa/contract/events.ts";
import { newId } from "@pupa/contract/ids.ts";
import { imageSentences } from "@pupa/contract/images.ts";
import {
	defaultAntigravityPermissions,
	defaultClaudePermissions,
	defaultCursorPermissions,
} from "@pupa/contract/permissions.ts";
import {
	firstMentionBlock,
	previewImageMentionBlock,
} from "./mention-block.ts";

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

test("a draft with images refuses a blocked agent and a model that cannot see them", () => {
	const claude = agent("claude");
	const composer: Member = {
		id: newId.member(),
		kind: "agent",
		handle: Handle.parse("composer"),
		displayName: "Composer",
		agent: {
			runner: "cursor",
			model: "composer-2.5",
			host: {
				kind: "machine",
				machineId: newId.machine(),
				machineName: "笔记本",
			},
			permissions: defaultCursorPermissions,
		},
	};
	const members = [claude, composer];
	assert.equal(
		previewImageMentionBlock(
			"@claude 看图",
			members,
			new Map([[claude.id, { hint: "正在检查。" }]]),
		),
		"正在检查。",
	);
	assert.equal(
		previewImageMentionBlock("@composer 看图", members, new Map()),
		imageSentences.model("Composer"),
	);
	assert.equal(
		previewImageMentionBlock("@claude 看图", members, new Map()),
		null,
	);
	const agyClaude: Member = {
		id: newId.member(),
		kind: "agent",
		handle: Handle.parse("agy"),
		displayName: "Antigravity",
		agent: {
			runner: "antigravity",
			model: "claude-opus-5-5",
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
	assert.equal(
		previewImageMentionBlock("@agy 看图", [agyClaude], new Map(), [
			"image/png",
			"video/mp4",
			"application/pdf",
		]),
		null,
	);
	assert.equal(
		previewImageMentionBlock("@agy 听音频", [agyClaude], new Map(), [
			"audio/wav",
		]),
		imageSentences.modality("Antigravity", "audio"),
	);
	assert.equal(
		previewImageMentionBlock("@gem 听音频", [agyGemini], new Map(), [
			"image/png",
			"application/pdf",
			"audio/wav",
			"video/mp4",
			"text/markdown",
		]),
		null,
	);
	assert.equal(
		previewImageMentionBlock("@claude 听音频", members, new Map(), [
			"audio/mpeg",
		]),
		imageSentences.modality("claude", "audio"),
	);
	assert.equal(
		previewImageMentionBlock("@claude 看PDF", members, new Map(), [
			"application/pdf",
			"text/plain",
		]),
		null,
	);
	assert.equal(firstMentionBlock("@agy 只写字", [agyClaude], new Map()), null);
	assert.equal(firstMentionBlock("@composer 只写字", members, new Map()), null);

	// 2.A: multi-@ hard block when any mentioned agent lacks an attached modality
	assert.equal(
		previewImageMentionBlock(
			"@claude @gem 听音频",
			[claude, agyGemini],
			new Map(),
			["audio/mpeg"],
		),
		imageSentences.modality("claude", "audio"),
	);

	// 4.A: per-runner PDF inline cap (Claude 10 MiB vs Gemini 20 MiB)
	const pdf15 = {
		id: newId.image(),
		name: "report.pdf",
		mediaType: "application/pdf" as const,
		bytes: 15 * 1024 * 1024,
	};
	assert.equal(
		previewImageMentionBlock("@claude 审一下", [claude], new Map(), [pdf15]),
		imageSentences.overRunnerCap("claude", "pdf", 10 * 1024 * 1024),
	);
	assert.equal(
		previewImageMentionBlock("@gem 审一下", [agyGemini], new Map(), [pdf15]),
		null,
	);
});
