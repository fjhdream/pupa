import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@pupa/contract/ids.ts";
import { emptyRoom, reduceRoom } from "@pupa/contract/room.ts";
import { FinalizeEditionRequest } from "@pupa/contract/web-api.ts";
import { ArtifactName } from "@pupa/contract/workspaces.ts";
import { applyLanguage } from "../../i18n.ts";
import { feedEntries } from "../rooms/run-group.ts";
import { loadProof } from "./artifact-proof.ts";
import {
	artifactMetaLine,
	artifactSecondaryExcerpt,
	buildDeliverableLineageKey,
	codeRefLineageKey,
	defaultEditionSummary,
	deliverableFormLabel,
	deliverableKindLabel,
	detectDeliverableFromUrl,
	editionCaption,
	externalUrlOf,
	linkLineageKey,
	safeHttpUrl,
} from "./deliverables.ts";

test("detectDeliverableFromUrl parses GitHub PR, commit, GitLab MR, and typed links", () => {
	const pr = detectDeliverableFromUrl(
		"https://github.com/org/pupa/pull/418/files",
	);
	assert.ok(pr !== undefined && pr.kind === "code-ref");
	assert.equal(pr.provider, "github");
	assert.equal(pr.repo, "org/pupa");
	assert.equal(pr.prNumber, 418);
	assert.equal(pr.ref, "pr-418");
	assert.equal(pr.suggestedLineageKey, "code/github/org/pupa/pr-418");
	assert.equal(ArtifactName.safeParse(pr.suggestedName).success, true);
	assert.equal(ArtifactName.safeParse(pr.suggestedLineageKey).success, true);

	const prRepoA = detectDeliverableFromUrl(
		"https://github.com/org/repo-a/pull/1",
	);
	const prRepoB = detectDeliverableFromUrl(
		"https://github.com/org/repo-b/pull/1",
	);
	assert.ok(prRepoA?.kind === "code-ref" && prRepoB?.kind === "code-ref");
	assert.notEqual(prRepoA.suggestedLineageKey, prRepoB.suggestedLineageKey);
	assert.equal(
		prRepoA.suggestedLineageKey,
		codeRefLineageKey("github", "org/repo-a", "pr-1"),
	);
	assert.equal(
		prRepoB.suggestedLineageKey,
		codeRefLineageKey("github", "org/repo-b", "pr-1"),
	);

	const commit = detectDeliverableFromUrl(
		"https://github.com/org/pupa/commit/8f3a1c2d4e",
	);
	assert.ok(commit !== undefined && commit.kind === "code-ref");
	assert.equal(commit.commitSha, "8f3a1c2d4e");
	assert.equal(commit.ref, "8f3a1c2");
	assert.equal(commit.suggestedLineageKey, "code/github/org/pupa/8f3a1c2");

	const mr = detectDeliverableFromUrl(
		"https://gitlab.com/team/core/pupa/-/merge_requests/92",
	);
	assert.ok(mr !== undefined && mr.kind === "code-ref");
	assert.equal(mr.provider, "gitlab");
	assert.equal(mr.repo, "team/core/pupa");
	assert.equal(mr.prNumber, 92);
	assert.equal(mr.suggestedLineageKey, "code/gitlab/team/core/pupa/mr-92");
	assert.equal(ArtifactName.safeParse(mr.suggestedLineageKey).success, true);

	const figma = detectDeliverableFromUrl(
		"https://www.figma.com/file/abc123/Colophon",
	);
	assert.ok(figma !== undefined && figma.kind === "link");
	assert.equal(figma.category, "design");

	const deploy = detectDeliverableFromUrl(
		"https://staging.pupa.example/release",
	);
	assert.ok(deploy !== undefined && deploy.kind === "link");
	assert.equal(deploy.category, "deploy");

	const issue = detectDeliverableFromUrl(
		"https://github.com/org/pupa/issues/77",
	);
	assert.ok(issue !== undefined && issue.kind === "link");
	assert.equal(issue.category, "issue");

	const docA = detectDeliverableFromUrl(
		"https://docs.example.com/product-a/overview",
	);
	const docB = detectDeliverableFromUrl(
		"https://docs.example.com/product-b/overview",
	);
	const docQuery = detectDeliverableFromUrl(
		"https://docs.example.com/product-a/overview?v=2",
	);
	assert.ok(
		docA?.kind === "link" && docB?.kind === "link" && docQuery?.kind === "link",
	);
	assert.notEqual(docA.suggestedLineageKey, docB.suggestedLineageKey);
	assert.notEqual(docA.suggestedLineageKey, docQuery.suggestedLineageKey);
	assert.equal(
		docA.suggestedLineageKey,
		linkLineageKey("https://docs.example.com/product-a/overview"),
	);
	for (const item of [docA, docB, docQuery]) {
		assert.equal(
			ArtifactName.safeParse(item.suggestedLineageKey).success,
			true,
		);
	}
});

test("safeHttpUrl and detectDeliverableFromUrl reject non-http(s) protocols", () => {
	for (const bad of [
		"javascript:alert(1)",
		"data:text/html,<script>alert(1)</script>",
		"file:///etc/passwd",
		"http:not-a-slash-url",
		"not-a-url",
	]) {
		assert.equal(safeHttpUrl(bad), undefined);
		assert.equal(detectDeliverableFromUrl(bad), undefined);
	}
	assert.equal(safeHttpUrl("https://example.com/ok"), "https://example.com/ok");
	assert.equal(
		safeHttpUrl("  https://example.com/trimmed  "),
		"https://example.com/trimmed",
	);
	assert.equal(
		safeHttpUrl(`https://example.com/${"a".repeat(490)}`),
		undefined,
	);
});

test("defaultEditionSummary trims and clamps >400-unit focus without splitting surrogate pairs", () => {
	assert.equal(defaultEditionSummary("  核对定稿  "), "核对定稿");
	const longFocus = `  ${"核对PR#418与单元测试 ".repeat(40)}  `;
	assert.ok(longFocus.trim().length > 450);
	const clamped = defaultEditionSummary(longFocus);
	assert.ok(clamped.length <= 400);
	assert.ok(clamped.length >= 399);
	assert.equal(
		FinalizeEditionRequest.safeParse({
			summary: clamped,
			artifactIds: [],
			expectedEditionNumber: 0,
		}).success,
		true,
	);
	const exact450 = `${"中".repeat(225)}${"A".repeat(225)}`;
	assert.equal(defaultEditionSummary(exact450).length, 400);
	assert.equal(
		defaultEditionSummary(exact450),
		`${"中".repeat(225)}${"A".repeat(175)}`,
	);
	const emojis = `a${"🚀".repeat(210)}`;
	const clampedEmojis = defaultEditionSummary(emojis);
	assert.equal(clampedEmojis.length, 399);
	assert.equal(clampedEmojis.isWellFormed(), true);
	assert.equal(
		FinalizeEditionRequest.safeParse({
			summary: clampedEmojis,
			artifactIds: [],
			expectedEditionNumber: 0,
		}).success,
		true,
	);
});

test("artifactMetaLine, excerpt, externalUrlOf, and lineage key handle all 5 deliverable forms", () => {
	assert.equal(deliverableKindLabel("file"), "文件");
	assert.equal(deliverableKindLabel("code-ref"), "代码");
	assert.equal(deliverableKindLabel("check"), "验证");
	assert.equal(deliverableKindLabel("link"), "链接");
	assert.equal(deliverableKindLabel("decision"), "结论");

	const codeSource = {
		kind: "code-ref" as const,
		provider: "github" as const,
		repo: "org/pupa",
		ref: "fix/lease",
		commitSha: "8f3a1c2d4e",
		prNumber: 418,
		url: "https://github.com/org/pupa/pull/418",
		diffStat: { files: 11, additions: 342, deletions: 89 },
	};
	assert.equal(
		artifactMetaLine(codeSource),
		"org/pupa #418 · fix/lease · 8f3a1c2 · 11 文件 · +342 -89",
	);
	assert.equal(
		externalUrlOf(codeSource),
		"https://github.com/org/pupa/pull/418",
	);

	const checkSource = {
		kind: "check" as const,
		command: "pnpm test",
		status: "passed" as const,
		summary: "42 项测试全部通过",
	};
	assert.equal(artifactMetaLine(checkSource), "通过 · pnpm test");
	assert.equal(
		artifactSecondaryExcerpt(checkSource, undefined),
		"42 项测试全部通过",
	);
	assert.equal(externalUrlOf(checkSource), undefined);

	const decisionSource = {
		kind: "decision" as const,
		statement: "采用方案一：扩展 ArtifactSource 联合体",
	};
	assert.equal(artifactMetaLine(decisionSource), "决策结论");
	assert.equal(
		artifactSecondaryExcerpt(decisionSource, undefined),
		"采用方案一：扩展 ArtifactSource 联合体",
	);
	assert.equal(
		artifactSecondaryExcerpt(decisionSource, "自定义摘要"),
		"自定义摘要",
	);

	for (const kind of ["code-ref", "check", "link", "decision"] as const) {
		const key = buildDeliverableLineageKey(kind, "../odd/path\\name");
		assert.equal(ArtifactName.safeParse(key).success, true, key);
	}
});

test("feedEntries preserves edition and reopened timeline items", () => {
	const deliveryId = newId.delivery();
	const memberId = newId.member();
	const editionId = newId.edition();

	let state = reduceRoom(emptyRoom, {
		deliveryId,
		seq: 1,
		at: "2026-01-01T00:00:01.000Z",
		kind: "edition.finalized",
		edition: {
			id: editionId,
			number: 1,
			summary: "首版定稿",
			artifactIds: [],
			basedOnEditionId: null,
		},
		finalizedBy: memberId,
		strategy: "manual",
	});
	state = reduceRoom(state, {
		deliveryId,
		seq: 2,
		at: "2026-01-01T00:00:02.000Z",
		kind: "delivery.reopened",
		reopenedBy: memberId,
		fromEditionId: editionId,
		reason: "补充测试",
	});

	const entries = feedEntries(state.items, state.runs);
	assert.equal(entries.length, 2);
	assert.equal(entries[0]?.kind, "edition");
	assert.equal(entries[1]?.kind, "reopened");
});

test("existing previews, forms and edition counts follow language changes", async (t) => {
	t.after(() => applyLanguage("zh-CN", []));
	const preview = await loadProof(
		"/unused",
		"关闭.md",
		"text/markdown",
		0,
		new AbortController().signal,
	);
	assert.ok("message" in preview);
	assert.equal(preview.message, "文件为空。");
	applyLanguage("en", []);
	assert.equal(preview.message, "This file is empty.");
	assert.equal(deliverableFormLabel("code-ref"), "PR or commit");
	assert.equal(editionCaption(1, true, 1), "Edition 1 draft · 1 deliverable");
	assert.equal(editionCaption(2, false, 2), "Edition 2 · 2 deliverables");
	assert.equal(defaultEditionSummary("关闭"), "关闭");
	applyLanguage("zh-CN", []);
	assert.equal(preview.message, "文件为空。");
	assert.equal(deliverableFormLabel("code-ref"), "代码 PR");
});
