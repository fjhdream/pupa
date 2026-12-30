import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { newId, WorkspaceId } from "../../packages/contract/src/ids.ts";
import { createOrigin, git } from "./git-test-helpers.ts";
import { hidingWorkspace, type RunRequest } from "./runner.ts";
import { RunnerFailedError } from "./runner-failure.ts";
import {
	ensureExecutionWorkspace,
	executionWorkspace,
	guessMediaType,
	parseSyncDirective,
	resolveArtifactStagingPaths,
	scanOutboxFiles,
	scanOutboxFilesChecked,
	scanWorkspaceFiles,
	scanWorkspaceFilesChecked,
} from "./workspace.ts";
import { unfinishedWriteName } from "./workspace-scan.ts";

const dirs: string[] = [];
after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const tempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-workspace-"));
	dirs.push(dir);
	return dir;
};

const sha256 = (data: string | Uint8Array) =>
	createHash("sha256").update(data).digest("hex");

test("executionWorkspace resolves paths, defaults scratchDir, and deduplicates redactRoots", () => {
	const root = tempDir();
	const unnormalized = join(root, "nested", "..", "work");
	const expectedRoot = resolve(unnormalized);
	const explicitId = newId.workspace();

	const ws = executionWorkspace({
		id: explicitId,
		rootPath: unnormalized,
		redactRoots: [expectedRoot, "/srv/mount", "/srv/mount", ""],
	});

	assert.equal(ws.id, explicitId);
	assert.equal(ws.rootPath, expectedRoot);
	assert.equal(ws.inboxPath, join(expectedRoot, "inbox"));
	assert.equal(ws.outboxPath, join(expectedRoot, "outbox"));
	assert.equal(ws.scratchDir, join(expectedRoot, ".pupa-scratch"));
	assert.deepEqual(ws.redactRoots, [expectedRoot, "/srv/mount"]);

	const customScratch = join(root, "custom", "..", "scratch");
	const wsDefaultId = executionWorkspace({
		rootPath: expectedRoot,
		scratchDir: customScratch,
	});
	assert.equal(WorkspaceId.safeParse(wsDefaultId.id).success, true);
	assert.equal(wsDefaultId.scratchDir, resolve(customScratch));
	assert.deepEqual(wsDefaultId.redactRoots, [expectedRoot]);
});

test("ensureExecutionWorkspace creates root, inbox, outbox, and scratchDir idempotently", () => {
	const base = tempDir();
	const ws = executionWorkspace({
		rootPath: join(base, "agent-work"),
		scratchDir: join(base, "agent-scratch"),
	});

	assert.equal(ensureExecutionWorkspace(ws), ws);
	assert.equal(existsSync(ws.rootPath), true);
	assert.equal(existsSync(ws.inboxPath), true);
	assert.equal(existsSync(ws.outboxPath), true);
	assert.equal(existsSync(ws.scratchDir), true);

	writeFileSync(join(ws.inboxPath, "brief.txt"), "keep");
	assert.equal(ensureExecutionWorkspace(ws), ws);
	assert.equal(existsSync(join(ws.inboxPath, "brief.txt")), true);
});

test("parseSyncDirective extracts valid terminal pupa-sync fence and strips it cleanly", () => {
	const art1 = newId.artifact();
	const reply = [
		"我已经生成了新版 PPT 并放到 outbox。",
		"",
		"```pupa-sync",
		JSON.stringify({
			pullDesk: false,
			pullArtifacts: [art1],
			pushDesk: true,
			publishOutbox: true,
		}),
		"```",
	].join("\n");

	const parsed = parseSyncDirective(reply);
	assert.equal(parsed.text, "我已经生成了新版 PPT 并放到 outbox。");
	assert.deepEqual(parsed.directive, {
		pullDesk: false,
		pullArtifacts: [art1],
		pushDesk: true,
		publishOutbox: true,
	});

	const onlyFence = parseSyncDirective(
		'```pupa-sync\r\n{"pullDesk":true,"pullArtifacts":"latest"}\r\n```\r\n',
	);
	assert.equal(onlyFence.text, "");
	assert.deepEqual(onlyFence.directive, {
		pullDesk: true,
		pullArtifacts: "latest",
	});
});

test("a handoff fence after the sync fence keeps the sync terminal", () => {
	const reply = [
		"Pulled the review notes.",
		"",
		"```pupa-sync",
		'{ "publishOutbox": true }',
		"```",
		"",
		"```pupa-handoff",
		'{ "to": "@codex" }',
		"```",
	].join("\n");

	const parsed = parseSyncDirective(reply);

	assert.deepEqual(parsed.directive, { publishOutbox: true });
	assert.ok(parsed.text.includes("pupa-handoff"));
	assert.ok(!parsed.text.includes("pupa-sync"));
});

test("a check fence after the sync fence keeps the sync terminal", () => {
	const reply = [
		"Wrote the exporter.",
		"",
		"```pupa-sync",
		'{ "publishOutbox": true }',
		"```",
		"",
		"```pupa-check",
		'{ "checks": [{ "title": "导出有 24 行", "command": "wc -l out.csv" }] }',
		"```",
	].join("\n");

	const parsed = parseSyncDirective(reply);

	assert.deepEqual(parsed.directive, { publishOutbox: true });
	assert.ok(parsed.text.includes("pupa-check"));
	assert.ok(!parsed.text.includes("pupa-sync"));
});

test("parseSyncDirective ignores code samples, mid-reply fences, invalid JSON, and schema mismatches", () => {
	const plain = "Done with no directive.";
	assert.deepEqual(parseSyncDirective(plain), {
		text: plain,
		directive: null,
	});

	const insideFour = [
		"Example:",
		"````",
		"```pupa-sync",
		'{"publishOutbox":true}',
		"```",
		"````",
	].join("\n");
	assert.deepEqual(parseSyncDirective(insideFour), {
		text: insideFour,
		directive: null,
	});

	const insideTilde = [
		"~~~",
		"```pupa-sync",
		'{"publishOutbox":true}',
		"```",
		"~~~",
	].join("\n");
	assert.deepEqual(parseSyncDirective(insideTilde), {
		text: insideTilde,
		directive: null,
	});

	const indented = [
		"    ```pupa-sync",
		'    {"publishOutbox":true}',
		"    ```",
	].join("\n");
	assert.deepEqual(parseSyncDirective(indented), {
		text: indented,
		directive: null,
	});

	const followedByProse = [
		"```pupa-sync",
		'{"publishOutbox":true}',
		"```",
		"先别用这个示例。",
	].join("\n");
	assert.deepEqual(parseSyncDirective(followedByProse), {
		text: followedByProse,
		directive: null,
	});

	const exampleThenReal = [
		followedByProse,
		"```pupa-sync",
		'{"pushDesk":true}',
		"```",
	].join("\n");
	assert.deepEqual(parseSyncDirective(exampleThenReal), {
		text: followedByProse,
		directive: { pushDesk: true },
	});

	for (const bad of [
		"Ok.\n```pupa-sync\n{not json\n```",
		'Ok.\n```pupa-sync\n{"pullDesk":"yes"}\n```',
		'Ok.\n```pupa-sync\n{"pullArtifacts":["not-an-id"]}\n```',
		'Ok.\n```pupa-sync\n{"unknownKey":true}\n```',
		'Ok.\n```pupa-sync\n{"pushDesk":true}',
	]) {
		assert.deepEqual(parseSyncDirective(bad), { text: bad, directive: null });
	}
});

test("parseSyncDirective coexists with a trailing pupa-context fence in either order", () => {
	const contextFence = [
		"```pupa-context",
		'{"patches":[{"op":"complete-focus"}]}',
		"```",
	].join("\n");

	const syncFirst = [
		"写好了。",
		"",
		"```pupa-sync",
		'{"publishOutbox":true}',
		"```",
		"",
		contextFence,
	].join("\n");
	assert.deepEqual(parseSyncDirective(syncFirst), {
		text: ["写好了。", "", contextFence].join("\n"),
		directive: { publishOutbox: true },
	});

	const contextFirst = [
		"写好了。",
		"",
		contextFence,
		"",
		"```pupa-sync",
		'{"pushDesk":true}',
		"```",
	].join("\n");
	assert.deepEqual(parseSyncDirective(contextFirst), {
		text: ["写好了。", "", contextFence].join("\n"),
		directive: { pushDesk: true },
	});
});

test("parseSyncDirective coexists with trailing pupa-deliverable and pupa-context fences", () => {
	const contextFence = [
		"```pupa-context",
		'{"patches":[{"op":"complete-focus"}]}',
		"```",
	].join("\n");
	const deliverableFence = [
		"```pupa-deliverable",
		'{"deliverables":[],"requestReview":true}',
		"```",
	].join("\n");
	const syncFence = ["```pupa-sync", '{"publishOutbox":true}', "```"].join(
		"\n",
	);

	const syncThenDeliverable = [
		"完成。",
		"",
		syncFence,
		"",
		deliverableFence,
	].join("\n");
	assert.deepEqual(parseSyncDirective(syncThenDeliverable), {
		text: ["完成。", "", deliverableFence].join("\n"),
		directive: { publishOutbox: true },
	});

	const syncDeliverableContext = [
		"完成。",
		"",
		syncFence,
		"",
		deliverableFence,
		"",
		contextFence,
	].join("\n");
	assert.deepEqual(parseSyncDirective(syncDeliverableContext), {
		text: ["完成。", "", deliverableFence, "", contextFence].join("\n"),
		directive: { publishOutbox: true },
	});

	const syncThenInvalidDeliverable = [
		"示例。",
		"",
		syncFence,
		"",
		"```pupa-deliverable",
		"not-json",
		"```",
	].join("\n");
	assert.deepEqual(parseSyncDirective(syncThenInvalidDeliverable), {
		text: syncThenInvalidDeliverable,
		directive: null,
	});
});

test("guessMediaType maps common office, media, archive, and code extensions", () => {
	const cases: readonly [string, string][] = [
		[
			"slides/deck.PPTX",
			"application/vnd.openxmlformats-officedocument.presentationml.presentation",
		],
		[
			"report.docx",
			"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		],
		[
			"sheet.xlsx",
			"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		],
		["spec.pdf", "application/pdf"],
		["notes.txt", "text/plain"],
		["README.md", "text/markdown"],
		["table.csv", "text/csv"],
		["data.json", "application/json"],
		["index.html", "text/html"],
		["feed.xml", "application/xml"],
		["shot.png", "image/png"],
		["a.jpg", "image/jpeg"],
		["b.jpeg", "image/jpeg"],
		["c.gif", "image/gif"],
		["d.webp", "image/webp"],
		["icon.svg", "image/svg+xml"],
		["voice.mp3", "audio/mpeg"],
		["voice.wav", "audio/wav"],
		["voice.m4a", "audio/mp4"],
		["voice.ogg", "audio/ogg"],
		["clip.mp4", "video/mp4"],
		["clip.mov", "video/quicktime"],
		["clip.webm", "video/webm"],
		["bundle.zip", "application/zip"],
		["bundle.tar", "application/x-tar"],
		["bundle.gz", "application/gzip"],
		["app.ts", "text/typescript"],
		["App.tsx", "text/typescript"],
		["app.js", "text/javascript"],
		["App.jsx", "text/javascript"],
		["script.py", "text/x-python"],
		["main.go", "text/x-go"],
		["lib.rs", "text/x-rust"],
		["schema.sql", "application/sql"],
		["styles.css", "text/css"],
		["Makefile", "application/octet-stream"],
		["archive.unknownext", "application/octet-stream"],
	];
	for (const [filePath, expected] of cases) {
		assert.equal(guessMediaType(filePath), expected, filePath);
	}
});

test("scanWorkspaceFiles scans regular files deterministically, skips ignored dirs and symlinks, and enforces caps", () => {
	const base = tempDir();
	const ws = ensureExecutionWorkspace(
		executionWorkspace({ rootPath: join(base, "work") }),
	);
	const outside = join(base, "outside");
	mkdirSync(outside, { recursive: true });
	writeFileSync(join(outside, "secret.txt"), "top-secret");

	mkdirSync(join(ws.rootPath, ".git"), { recursive: true });
	mkdirSync(join(ws.rootPath, "node_modules", "pkg"), { recursive: true });
	mkdirSync(join(ws.rootPath, "src", "sub"), { recursive: true });

	writeFileSync(join(ws.rootPath, ".git", "index.lock"), "left behind");
	writeFileSync(join(ws.rootPath, "node_modules", "pkg", "index.js"), "x");
	writeFileSync(join(ws.rootPath, ".pupa-scratch", "gitconfig"), "git");
	writeFileSync(join(ws.rootPath, "inbox", "in.txt"), "in");
	writeFileSync(join(ws.rootPath, "outbox", "out.txt"), "out");
	writeFileSync(join(ws.rootPath, ".DS_Store"), "junk");
	writeFileSync(join(ws.rootPath, "src", ".DS_Store"), "junk");
	writeFileSync(join(ws.rootPath, "b.md"), "# B\n");
	writeFileSync(join(ws.rootPath, "src", "sub", "a.ts"), "export const x = 1;");
	if (process.platform !== "win32") {
		chmodSync(join(ws.rootPath, "b.md"), 0o644);
		chmodSync(join(ws.rootPath, "src", "sub", "a.ts"), 0o755);
	}
	symlinkSync(
		join(outside, "secret.txt"),
		join(ws.rootPath, "escape-file.txt"),
	);
	symlinkSync(outside, join(ws.rootPath, "escape-dir"));
	symlinkSync(join(outside, "missing.txt"), join(ws.rootPath, "dangling.txt"));

	const scanned = scanWorkspaceFiles(ws.rootPath);
	assert.deepEqual(
		scanned.map((f) => ({
			path: f.path,
			bytes: f.bytes,
			sha256: f.sha256,
			mediaType: f.mediaType,
		})),
		[
			{
				path: "b.md",
				bytes: 4,
				sha256: sha256("# B\n"),
				mediaType: "text/markdown",
			},
			{
				path: "src/sub/a.ts",
				bytes: 19,
				sha256: sha256("export const x = 1;"),
				mediaType: "text/typescript",
			},
		],
	);
	assert.equal(scanned[0]?.absPath, join(ws.rootPath, "b.md"));
	assert.equal(scanned[1]?.absPath, join(ws.rootPath, "src", "sub", "a.ts"));
	if (process.platform !== "win32") {
		assert.equal(scanned[0]?.executable, false);
		assert.equal(scanned[1]?.executable, true);
	}

	assert.equal(scanWorkspaceFiles(ws.rootPath, { maxFiles: 1 }).length, 1);
	assert.deepEqual(
		scanWorkspaceFiles(ws.rootPath, { maxTotalBytes: 10 }).map((f) => f.path),
		["b.md"],
	);
	assert.deepEqual(scanWorkspaceFiles(join(base, "missing")), []);
});

test("the scans leave out every repository and worktree with all its files, and keep the files next to them", () => {
	const base = tempDir();
	const ws = ensureExecutionWorkspace(
		executionWorkspace({ rootPath: join(base, "work") }),
	);
	const clone = join(ws.rootPath, "code", "deep", "app");
	mkdirSync(join(ws.rootPath, "code", "deep"), { recursive: true });
	git(base, "clone", "--quiet", createOrigin(join(base, "origin")), clone);
	git(clone, "worktree", "add", "--quiet", join(ws.rootPath, "code", "tree"));
	git(ws.rootPath, "init", "--quiet", "no-commit-yet");
	writeFileSync(join(ws.rootPath, "no-commit-yet", "draft.ts"), "draft");
	symlinkSync(clone, join(ws.rootPath, "linked"));
	// What a sandbox leaves behind, or a broken clone.
	mkdirSync(join(ws.rootPath, "empty-dir", ".git", "info"), {
		recursive: true,
	});
	writeFileSync(join(ws.rootPath, "empty-dir", ".git", "info", "x"), "x");
	writeFileSync(join(ws.rootPath, "empty-dir", "kept.md"), "kept");
	writeFileSync(join(ws.rootPath, ".git"), "");
	writeFileSync(join(ws.rootPath, "code", "notes.md"), "notes");

	assert.deepEqual(
		scanWorkspaceFilesChecked(ws.rootPath).files.map((file) => file.path),
		["code/notes.md", "empty-dir/kept.md"],
	);

	git(base, "clone", "--quiet", clone, join(ws.outboxPath, "app"));
	writeFileSync(join(ws.outboxPath, "report.md"), "report");
	rmSync(join(ws.rootPath, ".git"));
	git(ws.rootPath, "init", "--quiet");
	assert.deepEqual(scanWorkspaceFiles(ws.rootPath), []);
	assert.deepEqual(
		scanOutboxFiles(ws.outboxPath).map((file) => file.path),
		["report.md"],
	);
});

test("a write that a crash cut short is not a file of the workspace", () => {
	const rootPath = tempDir();
	writeFileSync(join(rootPath, unfinishedWriteName()), "hal");
	writeFileSync(join(rootPath, ".pupa-sync-notes.tmp"), "A person's file");
	assert.deepEqual(
		scanWorkspaceFiles(rootPath).map((file) => file.path),
		[".pupa-sync-notes.tmp"],
	);
});

test("scanOutboxFiles scans nested outbox files relative to outboxPath and skips symlinks and .DS_Store", () => {
	const base = tempDir();
	const ws = ensureExecutionWorkspace(
		executionWorkspace({ rootPath: join(base, "work") }),
	);
	const secret = join(base, "secret.txt");
	writeFileSync(secret, "secret");

	mkdirSync(join(ws.outboxPath, "slides"), { recursive: true });
	writeFileSync(join(ws.outboxPath, ".DS_Store"), "junk");
	writeFileSync(join(ws.outboxPath, "slides", "deck.pptx"), "pptx-bytes");
	writeFileSync(join(ws.outboxPath, "summary.md"), "summary");
	symlinkSync(secret, join(ws.outboxPath, "leak.txt"));

	const outbox = scanOutboxFiles(ws.outboxPath);
	assert.deepEqual(
		outbox.map((f) => ({
			path: f.path,
			bytes: f.bytes,
			sha256: f.sha256,
			mediaType: f.mediaType,
		})),
		[
			{
				path: "slides/deck.pptx",
				bytes: 10,
				sha256: sha256("pptx-bytes"),
				mediaType:
					"application/vnd.openxmlformats-officedocument.presentationml.presentation",
			},
			{
				path: "summary.md",
				bytes: 7,
				sha256: sha256("summary"),
				mediaType: "text/markdown",
			},
		],
	);
	assert.deepEqual(scanOutboxFiles(join(base, "no-such-outbox")), []);
});

test("hidingWorkspace scrubs rootPath and redactRoots from steps, reply, and failures", async () => {
	const ws = executionWorkspace({
		rootPath: "/srv/workspaces/wsp_1",
		redactRoots: ["/Users/alice/PrivateMount"],
	});
	const req: RunRequest = {
		prompt: "go",
		systemPrompt: "",
		workspace: ws,
		model: "claude-sonnet-5-5",
		signal: new AbortController().signal,
	};
	const steps: unknown[] = [];
	const okRunner = hidingWorkspace(async (_request, emit) => {
		emit({
			kind: "note",
			text: "Read /srv/workspaces/wsp_1/inbox/a.md and /Users/alice/PrivateMount/b.md",
		});
		emit({
			kind: "tool",
			callId: "c1",
			tool: "Read",
			summary: "/Users/alice/PrivateMount/b.md",
		});
		return {
			reply: "Saved to /srv/workspaces/wsp_1/outbox/deck.pptx",
		};
	});

	const result = await okRunner(req, (step) => steps.push(step));
	assert.deepEqual(result, { reply: "Saved to ./outbox/deck.pptx" });
	assert.deepEqual(steps, [
		{ kind: "note", text: "Read ./inbox/a.md and ./b.md" },
		{ kind: "tool", callId: "c1", tool: "Read", summary: "./b.md" },
	]);

	const failingRunner = hidingWorkspace(async () => {
		throw new RunnerFailedError({
			reason: "agent",
			detail: "failed at /Users/alice/PrivateMount/secret.txt",
		});
	});
	await assert.rejects(
		failingRunner(req, () => {}),
		(error: unknown) => {
			assert.ok(error instanceof RunnerFailedError);
			assert.equal(error.failure.detail, "failed at ./secret.txt");
			return true;
		},
	);
});

test("scanOutboxFiles and scanWorkspaceFiles reject symlinked scan roots", () => {
	const base = tempDir();
	const outside = join(base, "outside");
	mkdirSync(outside, { recursive: true });
	writeFileSync(join(outside, "secret.txt"), "do-not-exfiltrate");

	const ws = ensureExecutionWorkspace(
		executionWorkspace({ rootPath: join(base, "work") }),
	);
	rmSync(ws.outboxPath, { recursive: true, force: true });
	symlinkSync(outside, ws.outboxPath);

	assert.deepEqual(scanOutboxFiles(ws.outboxPath), []);
	assert.deepEqual(scanWorkspaceFiles(ws.outboxPath), []);
});

test("scanWorkspaceFilesChecked and scanOutboxFilesChecked report paths exceeding 160 chars as truncated", () => {
	const base = tempDir();
	const ws = ensureExecutionWorkspace(
		executionWorkspace({ rootPath: join(base, "long-paths") }),
	);
	const deepDir = join("a".repeat(60), "b".repeat(60), "c".repeat(60));
	mkdirSync(join(ws.rootPath, deepDir), { recursive: true });
	writeFileSync(join(ws.rootPath, deepDir, "file.txt"), "too-deep");
	const deskScan = scanWorkspaceFilesChecked(ws.rootPath);
	assert.equal(deskScan.truncated?.reason, "invalid-path");

	mkdirSync(join(ws.outboxPath, deepDir), { recursive: true });
	writeFileSync(join(ws.outboxPath, deepDir, "out.txt"), "too-deep");
	const outboxScan = scanOutboxFilesChecked(ws.outboxPath);
	assert.equal(outboxScan.truncated?.reason, "invalid-path");
});

test("resolveArtifactStagingPaths disambiguates simultaneous prefix and duplicate name conflicts", () => {
	const artFoo = { id: newId.artifact(), name: "foo", version: 1 };
	const artFooBar = { id: newId.artifact(), name: "foo/bar", version: 1 };
	const artDup1 = { id: newId.artifact(), name: "deck.pptx", version: 1 };
	const artDup2 = { id: newId.artifact(), name: "deck.pptx", version: 2 };
	const artPlain = { id: newId.artifact(), name: "notes.md", version: 1 };

	const plan = resolveArtifactStagingPaths([
		artFoo,
		artFooBar,
		artDup1,
		artDup2,
		artPlain,
	]);
	const byId = new Map(plan.map((item) => [item.artifact.id, item.stagePath]));

	assert.equal(byId.get(artFooBar.id), "foo/bar");
	assert.equal(byId.get(artPlain.id), "notes.md");
	assert.notEqual(byId.get(artFoo.id), "foo");
	assert.ok(byId.get(artFoo.id)?.includes(artFoo.id));
	assert.notEqual(byId.get(artDup1.id), byId.get(artDup2.id));
	assert.ok(byId.get(artDup1.id)?.endsWith(".pptx"));
	assert.ok(byId.get(artDup2.id)?.endsWith(".pptx"));
});

test("resolveArtifactStagingPaths bounds disambiguated paths under long directories and extensions", () => {
	const longDir = "a".repeat(130);
	const artLongPrefix = {
		id: newId.artifact(),
		name: `${longDir}/f`,
		version: 1,
	};
	const artLongChild = {
		id: newId.artifact(),
		name: `${longDir}/f/child`,
		version: 1,
	};
	const longExtName = `doc.${"x".repeat(150)}`;
	const artLongExt1 = { id: newId.artifact(), name: longExtName, version: 1 };
	const artLongExt2 = { id: newId.artifact(), name: longExtName, version: 2 };
	const leadingSpaceDir = "b".repeat(130);
	const artSpacePrefix = {
		id: newId.artifact(),
		name: `${leadingSpaceDir}/ f`,
		version: 1,
	};
	const artSpaceChild = {
		id: newId.artifact(),
		name: `${leadingSpaceDir}/ f/child`,
		version: 1,
	};

	const plan = resolveArtifactStagingPaths([
		artLongPrefix,
		artLongChild,
		artLongExt1,
		artLongExt2,
		artSpacePrefix,
		artSpaceChild,
	]);
	const byId = new Map(plan.map((item) => [item.artifact.id, item.stagePath]));

	assert.equal(plan.length, 6);
	assert.equal(new Set(plan.map((item) => item.stagePath)).size, 6);
	for (const { stagePath } of plan) {
		assert.ok(stagePath.length <= 160, `exceeded 160 chars: ${stagePath}`);
	}
	assert.equal(byId.get(artLongChild.id), `${longDir}/f/child`);
	assert.notEqual(byId.get(artLongPrefix.id), `${longDir}/f`);
	assert.notEqual(byId.get(artLongExt1.id), byId.get(artLongExt2.id));
	assert.equal(byId.get(artSpaceChild.id), `${leadingSpaceDir}/ f/child`);
	assert.notEqual(byId.get(artSpacePrefix.id), `${leadingSpaceDir}/ f`);

	// 80 Chinese characters (240 UTF-8 bytes) alongside its /child descendant
	// and a 100-Chinese-character standalone filename (304 UTF-8 bytes) must
	// produce staging basenames strictly within the 255-byte Linux NAME_MAX.
	const cjk80 = "中".repeat(80);
	const artCjkPrefix = { id: newId.artifact(), name: cjk80, version: 1 };
	const artCjkChild = {
		id: newId.artifact(),
		name: `${cjk80}/child`,
		version: 1,
	};
	const artCjk100 = {
		id: newId.artifact(),
		name: `${"文".repeat(100)}.pdf`,
		version: 1,
	};
	const cjkPlan = resolveArtifactStagingPaths([
		artCjkPrefix,
		artCjkChild,
		artCjk100,
	]);
	assert.equal(cjkPlan.length, 3);
	assert.equal(new Set(cjkPlan.map((item) => item.stagePath)).size, 3);
	for (const { stagePath } of cjkPlan) {
		assert.ok(stagePath.length <= 160, `exceeded 160 chars: ${stagePath}`);
		for (const segment of stagePath.split("/")) {
			assert.ok(
				Buffer.byteLength(segment, "utf8") <= 255,
				`segment exceeded 255 UTF-8 bytes (${Buffer.byteLength(segment, "utf8")}): ${segment}`,
			);
		}
	}
});
