import assert from "node:assert/strict";
import { test } from "node:test";
import { Handle, TimelineEvent } from "./events.ts";
import { newId } from "./ids.ts";
import {
	emptyRoom,
	latestArtifacts,
	reduceRoom,
	workspaceOfMember,
} from "./room.ts";
import {
	AddAgentWorkspace,
	AgentWorkspace,
	ArtifactName,
	ArtifactSource,
	artifactNameFromHeader,
	artifactNameHeader,
	artifactRunHeader,
	artifactSummaryHeader,
	artifactWorkspaceHeader,
	cleanArtifactName,
	DeliverableDirective,
	HttpUrl,
	MachineMount,
	MessageSyncOverride,
	MountName,
	NonFileArtifactSource,
	RoomArtifact,
	Sha256,
	SyncDirection,
	WorkspaceFileEntry,
	WorkspaceSyncDirective,
} from "./workspaces.ts";

const sha = (ch: string) => ch.repeat(64);

test("artifact names reject traversal and clean untrusted headers", () => {
	assert.equal(ArtifactName.safeParse("slides/deck.pptx").success, true);
	assert.equal(ArtifactName.safeParse("../secret.txt").success, false);
	assert.equal(ArtifactName.safeParse("/etc/passwd").success, false);
	assert.equal(ArtifactName.safeParse("dir\\file.docx").success, false);

	assert.equal(cleanArtifactName("../../报告/终稿.docx"), "报告/终稿.docx");
	assert.equal(cleanArtifactName("///"), "artifact.bin");
	assert.equal(cleanArtifactName(undefined), "artifact.bin");
	assert.equal(cleanArtifactName("dir\\re\r\npo\0rt.md"), "dir/report.md");
	assert.equal(
		artifactNameFromHeader(encodeURIComponent("audio/旁白 v2.wav")),
		"audio/旁白 v2.wav",
	);
	assert.equal(artifactNameFromHeader(undefined), "artifact.bin");
});

test("a Sha256 is 64 lowercase hex characters with nothing around them", () => {
	const digest = "0123456789abcdef".repeat(4);
	assert.equal(Sha256.parse(digest), digest);
	for (const bad of [
		`../${digest}`,
		`${digest}/../x`,
		`${digest}0`,
		digest.slice(1),
		digest.toUpperCase(),
	]) {
		assert.equal(Sha256.safeParse(bad).success, false, bad);
	}
});

test("a commit is 7 to 40 lowercase hex characters with nothing around them", () => {
	function accepts(commitSha: string) {
		return ArtifactSource.safeParse({
			kind: "code-ref",
			provider: "git",
			repo: "org/pupa",
			ref: "main",
			commitSha,
		}).success;
	}
	const digest = "0123456789abcdef0123456789abcdef01234567";
	for (const good of [digest, digest.slice(0, 7)]) {
		assert.equal(accepts(good), true, good);
	}
	for (const bad of [
		digest.slice(0, 6),
		`${digest}8`,
		`-${digest.slice(0, 7)}`,
		`${digest.slice(0, 7)}-`,
		`${digest.slice(0, 7)}\n`,
		"ABCDEF0",
	]) {
		assert.equal(accepts(bad), false, bad);
	}
});

test("the names a released machine or page sends keep their meaning", () => {
	assert.deepEqual(
		[
			artifactNameHeader,
			artifactRunHeader,
			artifactWorkspaceHeader,
			artifactSummaryHeader,
		],
		[
			"x-pupa-artifact-name",
			"x-pupa-run-id",
			"x-pupa-workspace-id",
			"x-pupa-artifact-summary",
		],
	);
	for (const direction of ["pull", "push", "both"]) {
		assert.equal(SyncDirection.parse(direction), direction);
	}
	for (const provider of ["github", "gitlab", "git"]) {
		const source = {
			kind: "code-ref",
			provider,
			repo: "org/pupa",
			ref: "main",
		};
		assert.deepEqual(ArtifactSource.parse(source), source);
	}
	for (const category of [
		"deploy",
		"design",
		"doc",
		"issue",
		"release",
		"other",
	]) {
		const source = { kind: "link", url: "https://pupa.test/x", category };
		assert.deepEqual(ArtifactSource.parse(source), source);
	}
	for (const override of [
		{ pull: false, push: true },
		{ pull: true, push: false },
	]) {
		assert.deepEqual(MessageSyncOverride.parse(override), override);
	}
});

test("a new agent workspace syncs automatically unless told otherwise", () => {
	const backing = { kind: "remote-desk" as const };
	assert.deepEqual(AddAgentWorkspace.parse({ backing }), {
		backing,
		syncMode: "auto",
	});
	assert.deepEqual(AddAgentWorkspace.parse({ backing, syncMode: "manual" }), {
		backing,
		syncMode: "manual",
	});
	const id = newId.workspace();
	assert.deepEqual(AgentWorkspace.parse({ id, backing }), {
		id,
		backing,
		syncMode: "auto",
	});
});

test("workspace and room artifact events fold cleanly into RoomState", () => {
	const deliveryId = newId.delivery();
	const humanId = newId.member();
	const agentId = newId.member();
	const workspaceId = newId.workspace();
	const art1 = newId.artifact();
	const art2 = newId.artifact();
	const mountName = MountName.parse("slides-dir");

	const workspace = AgentWorkspace.parse({
		id: workspaceId,
		backing: { kind: "host-mount", mountName },
		syncMode: "manual",
	});

	const events: TimelineEvent[] = [
		TimelineEvent.parse({
			deliveryId,
			seq: 1,
			at: "2026-12-05T10:00:00.000Z",
			kind: "member.joined",
			member: {
				id: agentId,
				kind: "agent",
				handle: Handle.parse("designer"),
				displayName: "设计师",
				agent: {
					runner: "claude-code",
					model: "claude-sonnet-5-5",
					host: {
						kind: "machine",
						machineId: newId.machine(),
						machineName: "Studio Mac",
					},
					workspace,
				},
			},
		}),
		TimelineEvent.parse({
			deliveryId,
			seq: 2,
			at: "2026-12-05T10:01:00.000Z",
			kind: "artifact.published",
			artifact: {
				id: art1,
				lineageKey: "deck.pptx",
				name: "deck.pptx",
				version: 1,
				parentArtifactId: null,
				source: {
					kind: "file",
					mediaType:
						"application/vnd.openxmlformats-officedocument.presentationml.presentation",
					bytes: 4096,
					sha256: sha("a"),
				},
				createdBy: agentId,
				runId: null,
				workspaceId,
				summary: "初版 PPT",
			},
		}),
		TimelineEvent.parse({
			deliveryId,
			seq: 3,
			at: "2026-12-05T10:02:00.000Z",
			kind: "artifact.published",
			artifact: {
				id: art2,
				lineageKey: "deck.pptx",
				name: "deck.pptx",
				version: 2,
				parentArtifactId: art1,
				source: {
					kind: "file",
					mediaType:
						"application/vnd.openxmlformats-officedocument.presentationml.presentation",
					bytes: 5120,
					sha256: sha("b"),
				},
				createdBy: agentId,
				runId: null,
				workspaceId,
			},
		}),
		TimelineEvent.parse({
			deliveryId,
			seq: 4,
			at: "2026-12-05T10:03:00.000Z",
			kind: "artifact.accepted",
			artifactId: art2,
			lineageKey: "deck.pptx",
			acceptedBy: humanId,
			strategy: "manual",
			note: "确认采用终稿",
		}),
		TimelineEvent.parse({
			deliveryId,
			seq: 5,
			at: "2026-12-05T10:04:00.000Z",
			kind: "workspace.updated",
			workspaceId,
			memberId: agentId,
			syncMode: "auto",
			remoteRevision: 3,
			lastSyncedAt: "2026-12-05T10:04:00.000Z",
		}),
	];

	const state = events.reduce(reduceRoom, emptyRoom);

	const memberWorkspace = workspaceOfMember(state, agentId);
	assert.ok(memberWorkspace);
	assert.equal(memberWorkspace.id, workspaceId);
	assert.equal(memberWorkspace.syncMode, "auto");
	assert.equal(memberWorkspace.remoteRevision, 3);
	assert.equal(memberWorkspace.lastSyncedAt, "2026-12-05T10:04:00.000Z");
	assert.equal(memberWorkspace.lastSyncError, null);

	const latest = latestArtifacts(state);
	assert.equal(latest.length, 1);
	assert.equal(latest[0]?.id, art2);
	assert.equal(latest[0]?.version, 2);

	const accepted = state.acceptedArtifacts.get("deck.pptx");
	assert.ok(accepted);
	assert.equal(accepted.artifactId, art2);
	assert.equal(accepted.strategy, "manual");
	assert.equal(accepted.note, "确认采用终稿");

	assert.equal(
		state.items.filter((item) => item.kind === "artifact").length,
		2,
	);

	const revised = reduceRoom(
		state,
		TimelineEvent.parse({
			deliveryId,
			seq: 6,
			at: "2026-12-05T10:05:00.000Z",
			kind: "artifact.accepted",
			artifactId: art1,
			lineageKey: "deck.pptx",
			acceptedBy: humanId,
			strategy: "manual",
		}),
	);
	assert.deepEqual(
		revised.items.filter((item) => item.kind === "acceptance"),
		[
			{
				kind: "acceptance",
				seq: 4,
				at: "2026-12-05T10:03:00.000Z",
				artifactId: art2,
				acceptedBy: humanId,
				previousId: null,
			},
			{
				kind: "acceptance",
				seq: 6,
				at: "2026-12-05T10:05:00.000Z",
				artifactId: art1,
				acceptedBy: humanId,
				previousId: art2,
			},
		],
	);
	assert.equal(revised.acceptedArtifacts.get("deck.pptx")?.artifactId, art1);

	const directive = WorkspaceSyncDirective.parse({
		pullDesk: true,
		pullArtifacts: "latest",
		pushDesk: true,
		publishOutbox: true,
	});
	assert.equal(directive.publishOutbox, true);

	const regularEntry = WorkspaceFileEntry.parse({
		path: "notes.md",
		bytes: 12,
		sha256: sha("c"),
		mediaType: "text/markdown",
	});
	assert.equal(regularEntry.executable, undefined);

	const execEntry = WorkspaceFileEntry.parse({
		path: "build.sh",
		bytes: 32,
		sha256: sha("d"),
		mediaType: "application/octet-stream",
		executable: true,
	});
	assert.equal(execEntry.executable, true);
});

test("ArtifactSource validates all 5 deliverable forms and rejects non-http(s) URLs", () => {
	const fileSource = ArtifactSource.parse({
		kind: "file",
		mediaType: "text/markdown",
		bytes: 128,
		sha256: sha("e"),
	});
	assert.equal(fileSource.kind, "file");
	assert.equal(NonFileArtifactSource.safeParse(fileSource).success, false);

	const codeRef = ArtifactSource.parse({
		kind: "code-ref",
		provider: "github",
		repo: "org/pupa",
		ref: "fix/lease-epoch",
		commitSha: "8f3a1c2",
		prNumber: 418,
		url: "  https://github.com/org/pupa/pull/418  ",
		diffStat: { files: 11, additions: 342, deletions: 89 },
		excerpt: "lease epoch CAS fencing",
	});
	assert.equal(codeRef.kind, "code-ref");
	if (codeRef.kind === "code-ref") {
		assert.equal(codeRef.url, "https://github.com/org/pupa/pull/418");
	}
	assert.equal(NonFileArtifactSource.safeParse(codeRef).success, true);

	assert.equal(
		ArtifactSource.safeParse({
			kind: "code-ref",
			provider: "git",
			repo: "org/pupa",
			ref: "main",
			commitSha: "ZZZZZZZ",
		}).success,
		false,
	);
	assert.equal(
		ArtifactSource.safeParse({
			kind: "code-ref",
			provider: "git",
			repo: "org/pupa",
			ref: "main",
			commitSha: "123456",
		}).success,
		false,
	);

	const check = ArtifactSource.parse({
		kind: "check",
		command: "pnpm check:contract",
		status: "passed",
		summary: "All 42 contract tests passed",
		excerpt: "ok 42",
	});
	assert.equal(check.kind, "check");
	assert.equal(NonFileArtifactSource.safeParse(check).success, true);

	const linkDefault = ArtifactSource.parse({
		kind: "link",
		url: "http://staging.example.com/preview",
	});
	assert.equal(linkDefault.kind, "link");
	if (linkDefault.kind === "link") {
		assert.equal(linkDefault.category, "other");
	}

	const linkDesign = ArtifactSource.parse({
		kind: "link",
		url: "https://www.figma.com/file/abc",
		category: "design",
	});
	assert.equal(linkDesign.kind, "link");
	if (linkDesign.kind === "link") {
		assert.equal(linkDesign.category, "design");
	}

	const messageId = newId.message();
	const decision = ArtifactSource.parse({
		kind: "decision",
		statement: "Keep SSE timeout at 30s and retry with exponential backoff",
		sourceMessageId: messageId,
	});
	assert.equal(decision.kind, "decision");
	if (decision.kind === "decision") {
		assert.equal(decision.sourceMessageId, messageId);
	}

	for (const badUrl of [
		"http://",
		"https://",
		"javascript:alert(1)",
		"JAVASCRIPT:alert(1)",
		"file:///etc/passwd",
		"data:text/html,<script>alert(1)</script>",
		"ftp://example.com/file.zip",
		"http:not-a-slash-url",
		"http:pupa.test/?next=https://pupa.test/",
		`https://example.com/${"a".repeat(500)}`,
	]) {
		assert.equal(HttpUrl.safeParse(badUrl).success, false, badUrl);
		assert.equal(
			ArtifactSource.safeParse({ kind: "link", url: badUrl }).success,
			false,
			badUrl,
		);
		assert.equal(
			ArtifactSource.safeParse({
				kind: "code-ref",
				provider: "github",
				repo: "org/pupa",
				ref: "main",
				url: badUrl,
			}).success,
			false,
			badUrl,
		);
	}

	const artifact = RoomArtifact.parse({
		id: newId.artifact(),
		lineageKey: "code/pr-418",
		name: "PR #418",
		version: 1,
		parentArtifactId: null,
		source: codeRef,
		createdBy: newId.member(),
		runId: newId.run(),
		workspaceId: null,
		summary: "Add lease epoch CAS check",
	});
	assert.equal(artifact.source.kind, "code-ref");
});

test("text an artifact must carry is trimmed, and blank text is refused", () => {
	const file = {
		kind: "file",
		mediaType: "text/markdown",
		bytes: 1,
		sha256: sha("e"),
	};
	const code = {
		kind: "code-ref",
		provider: "git",
		repo: "org/pupa",
		ref: "main",
	};
	const check = {
		kind: "check",
		command: "pnpm test",
		status: "passed",
		summary: "ok",
	};
	const decision = { kind: "decision", statement: "Ship it" };
	for (const [source, field] of [
		[file, "mediaType"],
		[code, "repo"],
		[code, "ref"],
		[check, "command"],
		[check, "summary"],
		[decision, "statement"],
	] as const) {
		assert.deepEqual(ArtifactSource.parse({ ...source, [field]: " kept " }), {
			...source,
			[field]: "kept",
		});
		assert.equal(
			ArtifactSource.safeParse({ ...source, [field]: "  " }).success,
			false,
			`${source.kind} ${field}`,
		);
	}
	const entry = {
		path: "notes.md",
		bytes: 1,
		sha256: sha("e"),
		mediaType: "text/markdown",
	};
	assert.equal(
		WorkspaceFileEntry.parse({ ...entry, mediaType: " text/plain " }).mediaType,
		"text/plain",
	);
	assert.equal(
		WorkspaceFileEntry.safeParse({ ...entry, mediaType: " " }).success,
		false,
	);
	const [deliverable] = DeliverableDirective.parse({
		deliverables: [
			{ lineageKey: "d", name: "d", source: decision, summary: " why " },
		],
	}).deliverables;
	assert.equal(deliverable?.summary, "why");
	const artifact = {
		id: newId.artifact(),
		lineageKey: "d",
		name: "d",
		version: 1,
		parentArtifactId: null,
		source: decision,
		createdBy: newId.member(),
		runId: null,
		workspaceId: null,
	};
	assert.equal(
		RoomArtifact.parse({ ...artifact, summary: " why " }).summary,
		"why",
	);
	const mount = { name: "docs", label: " Team docs " };
	assert.equal(MachineMount.parse(mount).label, "Team docs");
	assert.equal(MachineMount.safeParse({ ...mount, label: " " }).success, false);
});

test("DeliverableDirective validates agent deliverable fences and enforces limits", () => {
	const empty = DeliverableDirective.parse({});
	assert.deepEqual(empty, { deliverables: [] });

	const parsed = DeliverableDirective.parse({
		deliverables: [
			{
				lineageKey: "code/pr-418",
				name: "PR #418",
				source: {
					kind: "code-ref",
					provider: "github",
					repo: "org/pupa",
					ref: "fix/lease-epoch",
					commitSha: "8f3a1c2",
					prNumber: 418,
					url: "https://github.com/org/pupa/pull/418",
				},
				summary: "Lease fencing fix",
			},
			{
				lineageKey: "check/unit",
				name: "pnpm test",
				source: {
					kind: "check",
					command: "pnpm test",
					status: "passed",
					summary: "120 passed",
				},
			},
		],
		requestReview: true,
	});
	assert.equal(parsed.deliverables.length, 2);
	assert.equal(parsed.requestReview, true);

	assert.equal(
		DeliverableDirective.safeParse({
			deliverables: [
				{
					lineageKey: "deck.pptx",
					name: "deck.pptx",
					source: {
						kind: "file",
						mediaType: "application/pdf",
						bytes: 100,
						sha256: sha("f"),
					},
				},
			],
		}).success,
		false,
	);

	const tooMany = Array.from({ length: 9 }, (_, i) => ({
		lineageKey: `decision/d-${i}`,
		name: `Decision ${i}`,
		source: { kind: "decision" as const, statement: `Statement ${i}` },
	}));
	assert.equal(
		DeliverableDirective.safeParse({ deliverables: tooMany }).success,
		false,
	);
});

test("RoomWorkspaceState lastSyncError tracks workspace.updated and run.finished sync transitions", () => {
	const deliveryId = newId.delivery();
	const agentId = newId.member();
	const workspaceId = newId.workspace();
	const triggerMessageId = newId.message();
	let seq = 0;
	function push(
		state: ReturnType<typeof reduceRoom>,
		body: Record<string, unknown>,
	) {
		seq += 1;
		return reduceRoom(
			state,
			TimelineEvent.parse({
				deliveryId,
				seq,
				at: `2026-12-05T10:${String(seq).padStart(2, "0")}:00.000Z`,
				...body,
			}),
		);
	}

	let state = push(emptyRoom, {
		kind: "member.joined",
		member: {
			id: agentId,
			kind: "agent",
			handle: Handle.parse("writer"),
			displayName: "Writer",
			agent: {
				runner: "claude-code",
				model: "claude-sonnet-5-5",
				host: { kind: "server" },
				workspace: {
					id: workspaceId,
					backing: { kind: "remote-desk" },
					syncMode: "auto",
				},
			},
		},
	});
	assert.equal(workspaceOfMember(state, agentId)?.lastSyncError, null);
	assert.equal(workspaceOfMember(state, agentId)?.lastSyncedAt, null);

	state = push(state, {
		kind: "workspace.updated",
		workspaceId,
		memberId: agentId,
		syncMode: "auto",
		remoteRevision: 1,
		lastSyncedAt: "2026-12-05T10:02:00.000Z",
	});
	assert.equal(
		workspaceOfMember(state, agentId)?.lastSyncedAt,
		"2026-12-05T10:02:00.000Z",
	);
	assert.equal(workspaceOfMember(state, agentId)?.lastSyncError, null);

	state = push(state, {
		kind: "workspace.updated",
		workspaceId,
		memberId: agentId,
		syncMode: "auto",
		lastSyncError: "远程清单版本冲突",
	});
	assert.equal(
		workspaceOfMember(state, agentId)?.lastSyncError,
		"远程清单版本冲突",
	);
	assert.equal(
		workspaceOfMember(state, agentId)?.lastSyncedAt,
		"2026-12-05T10:02:00.000Z",
	);

	state = push(state, {
		kind: "workspace.updated",
		workspaceId,
		memberId: agentId,
		syncMode: "manual",
	});
	assert.equal(workspaceOfMember(state, agentId)?.syncMode, "manual");
	assert.equal(
		workspaceOfMember(state, agentId)?.lastSyncError,
		"远程清单版本冲突",
	);
	assert.equal(
		workspaceOfMember(state, agentId)?.lastSyncedAt,
		"2026-12-05T10:02:00.000Z",
	);

	state = push(state, {
		kind: "workspace.updated",
		workspaceId,
		memberId: agentId,
		syncMode: "manual",
		remoteRevision: 2,
		lastSyncedAt: "2026-12-05T10:05:00.000Z",
	});
	assert.equal(workspaceOfMember(state, agentId)?.lastSyncError, null);
	assert.equal(
		workspaceOfMember(state, agentId)?.lastSyncedAt,
		"2026-12-05T10:05:00.000Z",
	);

	state = push(state, {
		kind: "workspace.updated",
		workspaceId,
		memberId: agentId,
		syncMode: "manual",
		lastSyncError: "网络超时",
	});
	assert.equal(workspaceOfMember(state, agentId)?.lastSyncError, "网络超时");
	state = push(state, {
		kind: "workspace.updated",
		workspaceId,
		memberId: agentId,
		syncMode: "manual",
		lastSyncError: null,
	});
	assert.equal(workspaceOfMember(state, agentId)?.lastSyncError, null);
	assert.equal(
		workspaceOfMember(state, agentId)?.lastSyncedAt,
		"2026-12-05T10:05:00.000Z",
	);

	const longDetail = `工作区同步失败：${"x".repeat(450)}`;
	const syncFailRun = newId.run();
	state = push(state, {
		kind: "run.queued",
		run: { id: syncFailRun, agentId, triggerMessageId },
	});
	state = push(state, {
		kind: "run.finished",
		runId: syncFailRun,
		outcome: {
			kind: "failed",
			failure: { reason: "agent", detail: longDetail },
		},
	});
	assert.equal(
		workspaceOfMember(state, agentId)?.lastSyncError,
		longDetail.slice(0, 400),
	);

	const otherFailRun = newId.run();
	state = push(state, {
		kind: "run.queued",
		run: { id: otherFailRun, agentId, triggerMessageId },
	});
	state = push(state, {
		kind: "run.finished",
		runId: otherFailRun,
		outcome: {
			kind: "failed",
			failure: { reason: "agent", detail: "普通运行错误" },
		},
	});
	assert.equal(
		workspaceOfMember(state, agentId)?.lastSyncError,
		longDetail.slice(0, 400),
	);

	const midRunSwitched = newId.run();
	state = push(state, {
		kind: "run.queued",
		run: { id: midRunSwitched, agentId, triggerMessageId },
	});
	state = push(state, {
		kind: "workspace.updated",
		workspaceId,
		memberId: agentId,
		syncMode: "auto",
	});
	assert.equal(
		workspaceOfMember(state, agentId)?.lastSyncError,
		longDetail.slice(0, 400),
	);
	state = push(state, {
		kind: "run.finished",
		runId: midRunSwitched,
		outcome: { kind: "succeeded", replyMessageId: newId.message() },
	});
	assert.equal(
		workspaceOfMember(state, agentId)?.lastSyncError,
		longDetail.slice(0, 400),
	);

	state = push(state, {
		kind: "workspace.updated",
		workspaceId,
		memberId: agentId,
		syncMode: "auto",
		lastSyncError: null,
	});
	assert.equal(workspaceOfMember(state, agentId)?.lastSyncError, null);

	state = push(state, {
		kind: "run.finished",
		runId: midRunSwitched,
		outcome: {
			kind: "failed",
			failure: { reason: "agent", detail: "工作区同步失败：重复完成事件" },
		},
	});
	assert.equal(workspaceOfMember(state, agentId)?.lastSyncError, null);
});
