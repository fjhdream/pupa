import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { newId } from "../../packages/contract/src/ids.ts";
import {
	inlineJobArtifactsLimit,
	type JobArtifactInput,
	type MachineHeartbeatRequest,
	type MachineJob,
	type MachineResultRequest,
	type MachineSyncTask,
	MachineToken,
	machineIdempotencyKeyHeader,
	machinePaths,
	machineRunEpochHeader,
} from "../../packages/contract/src/machine-api.ts";
import { defaultClaudePermissions } from "../../packages/contract/src/permissions.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import {
	contractHeader,
	contractVersion,
} from "../../packages/contract/src/version.ts";
import {
	artifactNameHeader,
	artifactRunHeader,
	MountName,
	type RoomArtifact,
	Sha256,
	type WorkspaceFileEntry,
	type WorkspaceManifest,
} from "../../packages/contract/src/workspaces.ts";
import { commitFile, createOrigin, git } from "../runtime/git-test-helpers.ts";
import { createLogger } from "../runtime/log.ts";
import {
	ensureExecutionWorkspace,
	executionWorkspace,
	WorkspaceMaterializationError,
	WorkspaceScanLimitError,
} from "../runtime/workspace.ts";
import { runMachine } from "./run-machine.ts";
import { createFetchMachineTransport } from "./transport.ts";
import {
	classifyMachineSyncError,
	executeSyncTask,
	fetchLatestArtifacts,
	parseMountSpecs,
	publishOutboxArtifacts,
	pullRemoteDesk,
	pushRemoteDesk,
	resolveExecutionWorkspace,
	stageRoomArtifacts,
	WorkspaceDeskNotInitializedError,
	WorkspaceDeskStaleError,
	workspaceLockKey,
} from "./workspace-sync.ts";

const dirs: string[] = [];
after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const tempDir = () => {
	const dir = mkdtempSync(join(realpathSync(tmpdir()), "pupa-ws-sync-"));
	dirs.push(dir);
	return dir;
};

const sha256 = (content: string | Uint8Array): Sha256 =>
	Sha256.parse(createHash("sha256").update(content).digest("hex"));

const token = MachineToken.parse(`pmt_${"a".repeat(43)}`);
const serverUrl = "http://127.0.0.1:8787";

test("parseMountSpecs parses name, optional label, resolves relative paths, and rejects duplicates and bad paths", () => {
	const base = tempDir();
	const projectDir = join(base, "my-slides");
	const docsDir = join(base, "docs");
	const regularFile = join(base, "file.txt");
	mkdirSync(projectDir);
	mkdirSync(docsDir);
	writeFileSync(regularFile, "not a dir");

	const ok = parseMountSpecs(
		["slides=./my-slides", `DesignDocs:设计文档=${docsDir}`],
		base,
	);
	assert.equal(ok.ok, true);
	if (ok.ok) {
		assert.deepEqual(ok.mounts, [
			{
				name: MountName.parse("slides"),
				label: "my-slides",
				rootPath: realpathSync.native(projectDir),
			},
			{
				name: MountName.parse("designdocs"),
				label: "设计文档",
				rootPath: realpathSync.native(docsDir),
			},
		]);
	}

	const dup = parseMountSpecs(
		[`Slides=${projectDir}`, `slides=${docsDir}`],
		base,
	);
	assert.equal(dup.ok, false);
	if (!dup.ok) assert.match(dup.error, /Duplicate mount name/);

	const missing = parseMountSpecs(
		[`gone=${join(base, "does-not-exist")}`],
		base,
	);
	assert.equal(missing.ok, false);

	const notDir = parseMountSpecs([`file=${regularFile}`], base);
	assert.equal(notDir.ok, false);

	const badName = parseMountSpecs([`-bad=${projectDir}`], base);
	assert.equal(badName.ok, false);

	const emptyLabel = parseMountSpecs([`slides:=${projectDir}`], base);
	assert.equal(emptyLabel.ok, false);

	const noEquals = parseMountSpecs(["slides"], base);
	assert.equal(noEquals.ok, false);
});

test("resolveExecutionWorkspace resolves remote-desk and host-mount, and reports unavailable mounts", () => {
	const root = tempDir();
	const mountDir = tempDir();
	const workspaceId = newId.workspace();
	const mounts = [
		{
			name: MountName.parse("slides"),
			label: "Slides",
			rootPath: mountDir,
		},
	];

	const remote = resolveExecutionWorkspace({
		workspaceId,
		backing: { kind: "remote-desk" },
		workspacesRoot: root,
		mounts,
	});
	assert.equal(remote.ok, true);
	if (remote.ok) {
		assert.equal(remote.workspace.id, workspaceId);
		assert.equal(remote.workspace.rootPath, join(root, workspaceId));
		assert.deepEqual(remote.workspace.redactRoots, [
			join(root, workspaceId),
			root,
		]);
	}

	const mounted = resolveExecutionWorkspace({
		workspaceId,
		backing: { kind: "host-mount", mountName: MountName.parse("slides") },
		workspacesRoot: root,
		mounts,
	});
	assert.equal(mounted.ok, true);
	if (mounted.ok) {
		assert.equal(mounted.workspace.rootPath, mountDir);
		assert.deepEqual(mounted.workspace.redactRoots, [mountDir, root]);
	}

	const missingMount = resolveExecutionWorkspace({
		workspaceId,
		backing: { kind: "host-mount", mountName: MountName.parse("other") },
		workspacesRoot: root,
		mounts,
	});
	assert.deepEqual(missingMount, {
		ok: false,
		detail: "本机挂载 other 不可用，请检查启动参数 --mount。",
	});

	rmSync(mountDir, { recursive: true, force: true });
	const goneOnDisk = resolveExecutionWorkspace({
		workspaceId,
		backing: { kind: "host-mount", mountName: MountName.parse("slides") },
		workspacesRoot: root,
		mounts,
	});
	assert.deepEqual(goneOnDisk, {
		ok: false,
		detail: "本机挂载 slides 不可用，请检查启动参数 --mount。",
	});
});

test("pullRemoteDesk downloads only missing or changed files, verifies SHA-256, and cleans only previously tracked stale files", async () => {
	const root = tempDir();
	const workspaceId = newId.workspace();
	const ws = ensureExecutionWorkspace(
		executionWorkspace({ id: workspaceId, rootPath: join(root, workspaceId) }),
	);
	writeFileSync(join(ws.rootPath, "local-untracked.txt"), "keep-me");
	writeFileSync(join(ws.inboxPath, "brief.md"), "inbox-keep");
	writeFileSync(join(ws.outboxPath, "draft.md"), "outbox-keep");

	const v1A = new TextEncoder().encode("hello v1");
	const v1B = new TextEncoder().encode("nested v1");
	const v2A = new TextEncoder().encode("hello v2");

	const blobs = new Map<string, Uint8Array>([
		[sha256(v1A), v1A],
		[sha256(v1B), v1B],
		[sha256(v2A), v2A],
	]);

	let manifest: WorkspaceManifest = {
		workspaceId,
		revision: 1,
		updatedAt: "2026-12-05T10:00:00.000Z",
		files: [
			{
				path: "a.txt",
				bytes: v1A.byteLength,
				sha256: sha256(v1A),
				mediaType: "text/plain",
			},
			{
				path: "nested/b.txt",
				bytes: v1B.byteLength,
				sha256: sha256(v1B),
				mediaType: "text/plain",
			},
		],
	};

	const downloadedBlobs: string[] = [];
	const mockFetch: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		const headers = new Headers(init?.headers);
		assert.equal(headers.get("authorization"), `Bearer ${token}`);
		assert.equal(headers.get(contractHeader), contractVersion.machine);
		if (url.pathname === machinePaths.workspaceManifest(workspaceId)) {
			return Response.json(manifest);
		}
		for (const [hash, bytes] of blobs) {
			if (
				url.pathname ===
				machinePaths.downloadWorkspaceBlob(workspaceId, Sha256.parse(hash))
			) {
				downloadedBlobs.push(hash);
				return new Response(Uint8Array.from(bytes), { status: 200 });
			}
		}
		return new Response(null, { status: 404 });
	};

	const first = await pullRemoteDesk({
		serverUrl,
		token,
		workspaceId,
		executionWs: ws,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.deepEqual(first, { revision: 1, downloaded: 2, unsent: false });
	assert.equal(readFileSync(join(ws.rootPath, "a.txt"), "utf8"), "hello v1");
	assert.equal(
		readFileSync(join(ws.rootPath, "nested/b.txt"), "utf8"),
		"nested v1",
	);

	// Pulling again with no changes downloads nothing.
	const second = await pullRemoteDesk({
		serverUrl,
		token,
		workspaceId,
		executionWs: ws,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.deepEqual(second, { revision: 1, downloaded: 0, unsent: false });
	assert.equal(downloadedBlobs.length, 2);

	// Revision 2 updates a.txt and deletes nested/b.txt.
	manifest = {
		workspaceId,
		revision: 2,
		updatedAt: "2026-12-05T10:05:00.000Z",
		files: [
			{
				path: "a.txt",
				bytes: v2A.byteLength,
				sha256: sha256(v2A),
				mediaType: "text/plain",
			},
		],
	};
	const third = await pullRemoteDesk({
		serverUrl,
		token,
		workspaceId,
		executionWs: ws,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.deepEqual(third, { revision: 2, downloaded: 1, unsent: false });
	assert.equal(readFileSync(join(ws.rootPath, "a.txt"), "utf8"), "hello v2");
	assert.equal(existsSync(join(ws.rootPath, "nested/b.txt")), false);
	assert.equal(existsSync(join(ws.rootPath, "nested")), false);
	// Untracked local file, inbox, outbox, and scratch marker stay intact.
	assert.equal(
		readFileSync(join(ws.rootPath, "local-untracked.txt"), "utf8"),
		"keep-me",
	);
	assert.equal(
		readFileSync(join(ws.inboxPath, "brief.md"), "utf8"),
		"inbox-keep",
	);
	assert.equal(
		readFileSync(join(ws.outboxPath, "draft.md"), "utf8"),
		"outbox-keep",
	);
	const marker = JSON.parse(
		readFileSync(join(ws.scratchDir, "synced-manifest.json"), "utf8"),
	) as { revision: number; paths: string[] };
	assert.deepEqual(marker, { revision: 2, paths: ["a.txt"] });

	// Corrupt blob response fails SHA-256 verification.
	manifest = {
		workspaceId,
		revision: 3,
		updatedAt: "2026-12-05T10:06:00.000Z",
		files: [
			{
				path: "corrupt.txt",
				bytes: 5,
				sha256: sha256("expected"),
				mediaType: "text/plain",
			},
		],
	};
	await assert.rejects(
		pullRemoteDesk({
			serverUrl,
			token,
			workspaceId,
			executionWs: ws,
			transport: createFetchMachineTransport(async (input) => {
				const url = new URL(String(input));
				if (url.pathname === machinePaths.workspaceManifest(workspaceId)) {
					return Response.json(manifest);
				}
				return new Response("tampered-bytes", { status: 200 });
			}),
		}),
		/SHA-256 mismatch/,
	);
	assert.equal(existsSync(join(ws.rootPath, "corrupt.txt")), false);
});

test("pushRemoteDesk uploads only missing blobs, commits updated manifest, and is idempotent when unchanged", async () => {
	const root = tempDir();
	const workspaceId = newId.workspace();
	const ws = ensureExecutionWorkspace(
		executionWorkspace({ id: workspaceId, rootPath: join(root, workspaceId) }),
	);
	writeFileSync(
		join(ws.scratchDir, "synced-manifest.json"),
		JSON.stringify({ revision: 4, paths: ["keep.txt"] }),
	);
	const unchangedBytes = new TextEncoder().encode("already-remote");
	const newBytes = new TextEncoder().encode("brand-new-content");
	writeFileSync(join(ws.rootPath, "keep.txt"), unchangedBytes);
	writeFileSync(join(ws.rootPath, "new-a.txt"), newBytes);
	writeFileSync(join(ws.rootPath, "new-b.txt"), newBytes);

	let remoteRevision = 4;
	let remoteFiles: WorkspaceFileEntry[] = [
		{
			path: "keep.txt",
			bytes: unchangedBytes.byteLength,
			sha256: sha256(unchangedBytes),
			mediaType: "text/plain",
		},
	];
	const uploadedShas: string[] = [];
	let commitCount = 0;

	const mockFetch: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";
		if (
			method === "GET" &&
			url.pathname === machinePaths.workspaceManifest(workspaceId)
		) {
			return Response.json({
				workspaceId,
				revision: remoteRevision,
				files: remoteFiles,
				updatedAt: "2026-12-05T10:00:00.000Z",
			} satisfies WorkspaceManifest);
		}
		if (
			method === "PUT" &&
			url.pathname.startsWith(`/api/machine/workspaces/${workspaceId}/blobs/`)
		) {
			const hash = url.pathname.split("/").pop() ?? "";
			const bodyBytes = new Uint8Array(
				await new Response(init?.body).arrayBuffer(),
			);
			assert.equal(sha256(bodyBytes), hash);
			uploadedShas.push(hash);
			return Response.json(
				{ sha256: hash, bytes: bodyBytes.byteLength },
				{ status: 201 },
			);
		}
		if (
			method === "POST" &&
			url.pathname === machinePaths.commitWorkspaceManifest(workspaceId)
		) {
			commitCount += 1;
			const body = JSON.parse(String(init?.body)) as {
				expectedRevision: number;
				files: WorkspaceFileEntry[];
			};
			assert.equal(body.expectedRevision, remoteRevision);
			remoteRevision += 1;
			remoteFiles = body.files;
			return Response.json({
				workspaceId,
				revision: remoteRevision,
				files: remoteFiles,
				updatedAt: "2026-12-05T10:01:00.000Z",
			} satisfies WorkspaceManifest);
		}
		return new Response(null, { status: 404 });
	};

	const pushed = await pushRemoteDesk({
		serverUrl,
		token,
		workspaceId,
		executionWs: ws,
		transport: createFetchMachineTransport(mockFetch),
	});
	// Duplicate content across new-a.txt & new-b.txt uploads the blob once, and keep.txt is skipped.
	assert.deepEqual(pushed, { revision: 5, uploaded: 1 });
	assert.deepEqual(uploadedShas, [sha256(newBytes)]);
	assert.equal(commitCount, 1);

	// Pushing again with no changes performs zero uploads and zero commits.
	const noop = await pushRemoteDesk({
		serverUrl,
		token,
		workspaceId,
		executionWs: ws,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.deepEqual(noop, { revision: 5, uploaded: 0 });
	assert.equal(commitCount, 1);

	// Deleting a local file commits with zero blob uploads.
	rmSync(join(ws.rootPath, "new-b.txt"));
	const deleted = await pushRemoteDesk({
		serverUrl,
		token,
		workspaceId,
		executionWs: ws,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.deepEqual(deleted, { revision: 6, uploaded: 0 });
	assert.equal(commitCount, 2);
	assert.deepEqual(
		remoteFiles.map((f) => f.path),
		["keep.txt", "new-a.txt"],
	);
});

test("stageRoomArtifacts skips matching files, guards auth headers by origin, cleans stale inbox files, and blocks symlink escapes", async () => {
	const root = tempDir();
	const workspaceId = newId.workspace();
	const ws = ensureExecutionWorkspace(
		executionWorkspace({ id: workspaceId, rootPath: join(root, workspaceId) }),
	);
	const serverContent = new TextEncoder().encode("server-artifact-bytes");
	const externalContent = new TextEncoder().encode("presigned-s3-bytes");
	const art1: JobArtifactInput = {
		id: newId.artifact(),
		lineageKey: "brief.md",
		name: "brief.md",
		version: 1,
		mediaType: "text/markdown",
		bytes: serverContent.byteLength,
		sha256: sha256(serverContent),
	};
	const art2: JobArtifactInput = {
		id: newId.artifact(),
		lineageKey: "slides/deck.pptx",
		name: "slides/deck.pptx",
		version: 2,
		mediaType:
			"application/vnd.openxmlformats-officedocument.presentationml.presentation",
		bytes: externalContent.byteLength,
		sha256: sha256(externalContent),
		downloadUrl: "https://storage.example.test/bucket/deck.pptx?sig=1",
	};

	writeFileSync(join(ws.inboxPath, "stale.txt"), "old");
	const seenAuth: Record<string, string | null> = {};
	let downloads = 0;

	const mockFetch: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		const headers = new Headers(init?.headers);
		seenAuth[url.origin] = headers.get("authorization");
		downloads += 1;
		if (
			url.pathname ===
			machinePaths.downloadWorkspaceArtifact(workspaceId, art1.id)
		) {
			return new Response(Uint8Array.from(serverContent), { status: 200 });
		}
		if (url.href === art2.downloadUrl) {
			return new Response(Uint8Array.from(externalContent), { status: 200 });
		}
		return new Response(null, { status: 404 });
	};

	const first = await stageRoomArtifacts({
		serverUrl,
		token,
		workspaceId,
		artifacts: [art1, art2],
		executionWs: ws,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.deepEqual(first, { staged: 2, downloaded: 2, removed: 1 });
	assert.equal(seenAuth[new URL(serverUrl).origin], `Bearer ${token}`);
	assert.equal(seenAuth["https://storage.example.test"], null);
	assert.equal(existsSync(join(ws.inboxPath, "stale.txt")), false);
	assert.equal(
		readFileSync(join(ws.inboxPath, "brief.md"), "utf8"),
		"server-artifact-bytes",
	);
	assert.equal(
		readFileSync(join(ws.inboxPath, "slides/deck.pptx"), "utf8"),
		"presigned-s3-bytes",
	);

	// Second call with identical artifacts skips all downloads.
	const second = await stageRoomArtifacts({
		serverUrl,
		token,
		workspaceId,
		artifacts: [art1, art2],
		executionWs: ws,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.deepEqual(second, { staged: 2, downloaded: 0, removed: 0 });
	assert.equal(downloads, 2);

	const brief = join(ws.inboxPath, art1.name);
	writeFileSync(brief, "edited-artifact-bytes");
	const repaired = await stageRoomArtifacts({
		serverUrl,
		token,
		workspaceId,
		artifacts: [art1, art2],
		executionWs: ws,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.equal(repaired.downloaded, 1);
	assert.equal(readFileSync(brief, "utf8"), "server-artifact-bytes");

	// Pre-planted symlink inside inbox is rejected.
	const outside = join(root, "outside");
	mkdirSync(outside);
	symlinkSync(outside, join(ws.inboxPath, "escape"));
	await assert.rejects(
		stageRoomArtifacts({
			serverUrl,
			token,
			workspaceId,
			artifacts: [
				{
					...art1,
					name: "escape/pwn.txt",
					lineageKey: "escape/pwn.txt",
				},
			],
			executionWs: ws,
			transport: createFetchMachineTransport(mockFetch),
		}),
		/symlink/,
	);
});

test("fetchLatestArtifacts and publishOutboxArtifacts round-trip headers and remove published outbox files only on 201", async () => {
	const root = tempDir();
	const workspaceId = newId.workspace();
	const runId = newId.run();
	const memberId = newId.member();
	const ws = ensureExecutionWorkspace(
		executionWorkspace({ id: workspaceId, rootPath: join(root, workspaceId) }),
	);
	mkdirSync(join(ws.outboxPath, "reports"), { recursive: true });
	writeFileSync(join(ws.outboxPath, "reports", "方案 v1.md"), "# 方案");

	const captured: {
		nameHeader: string | null;
		runHeader: string | null;
		contentType: string | null;
		body: string;
	}[] = [];

	const publishedArtifact: RoomArtifact = {
		id: newId.artifact(),
		lineageKey: "reports/方案 v1.md",
		name: "reports/方案 v1.md",
		version: 1,
		parentArtifactId: null,
		source: {
			kind: "file",
			mediaType: "text/markdown",
			bytes: Buffer.byteLength("# 方案"),
			sha256: sha256("# 方案"),
		},
		createdBy: memberId,
		runId,
		workspaceId,
	};

	// Non-201 leaves outbox file intact.
	await assert.rejects(
		publishOutboxArtifacts({
			serverUrl,
			token,
			workspaceId,
			runId,
			executionWs: ws,
			transport: createFetchMachineTransport(
				async () => new Response(null, { status: 500 }),
			),
		}),
		/HTTP 500/,
	);
	assert.equal(existsSync(join(ws.outboxPath, "reports", "方案 v1.md")), true);

	// HTTP 201 removes the published file and prunes empty outbox subdir.
	const published = await publishOutboxArtifacts({
		serverUrl,
		token,
		workspaceId,
		runId,
		executionWs: ws,
		transport: createFetchMachineTransport(async (input, init) => {
			const url = new URL(String(input));
			if (
				url.pathname === machinePaths.createWorkspaceArtifactUpload(workspaceId)
			) {
				return new Response(null, { status: 404 });
			}
			assert.equal(
				url.pathname,
				machinePaths.publishWorkspaceArtifact(workspaceId),
			);
			const headers = new Headers(init?.headers);
			captured.push({
				nameHeader: headers.get(artifactNameHeader),
				runHeader: headers.get(artifactRunHeader),
				contentType: headers.get("content-type"),
				body: new TextDecoder().decode(
					await new Response(init?.body).arrayBuffer(),
				),
			});
			return Response.json({ artifact: publishedArtifact }, { status: 201 });
		}),
	});
	assert.deepEqual(published, [publishedArtifact]);
	assert.deepEqual(captured, [
		{
			nameHeader: encodeURIComponent("reports/方案 v1.md"),
			runHeader: runId,
			contentType: "text/markdown",
			body: "# 方案",
		},
	]);
	assert.equal(existsSync(join(ws.outboxPath, "reports")), false);
	assert.equal(existsSync(ws.outboxPath), true);

	const fetched = await fetchLatestArtifacts({
		serverUrl,
		token,
		workspaceId,
		transport: createFetchMachineTransport(async (input) => {
			const url = new URL(String(input));
			assert.equal(url.pathname, machinePaths.workspaceArtifacts(workspaceId));
			assert.equal(publishedArtifact.source.kind, "file");
			if (publishedArtifact.source.kind !== "file") {
				assert.fail("expected file artifact");
			}
			return Response.json({
				artifacts: [
					{
						id: publishedArtifact.id,
						lineageKey: publishedArtifact.lineageKey,
						name: publishedArtifact.name,
						version: publishedArtifact.version,
						mediaType: publishedArtifact.source.mediaType,
						bytes: publishedArtifact.source.bytes,
						sha256: publishedArtifact.source.sha256,
					},
				],
			});
		}),
	});
	assert.equal(fetched.length, 1);
	assert.equal(fetched[0]?.id, publishedArtifact.id);
});

test("executeSyncTask runs remote-desk pull/push, skips desk sync on host-mount, and reports failures to completeWorkspaceSync", async () => {
	const workspacesRoot = tempDir();
	const hostMountDir = tempDir();
	writeFileSync(join(hostMountDir, "untracked-host-file.txt"), "hands-off");
	mkdirSync(join(hostMountDir, "outbox"), { recursive: true });
	writeFileSync(join(hostMountDir, "outbox", "deliverable.txt"), "ready");

	const workspaceId = newId.workspace();
	const deliveryId = newId.delivery();
	const memberId = newId.member();
	const mountName = MountName.parse("studio");
	const mounts = [{ name: mountName, label: "Studio", rootPath: hostMountDir }];

	const completed: unknown[] = [];
	let manifestCalls = 0;

	const hostTask: MachineSyncTask = {
		syncId: newId.workspaceSync(),
		workspaceId,
		deliveryId,
		backing: { kind: "host-mount", mountName },
		direction: "both",
		remoteRevision: 0,
		artifacts: [],
	};

	const hostResult = await executeSyncTask({
		serverUrl,
		token,
		task: hostTask,
		workspacesRoot,
		mounts,
		transport: createFetchMachineTransport(async (input, init) => {
			const url = new URL(String(input));
			if (url.pathname.includes("/manifest")) {
				manifestCalls += 1;
				return new Response(null, { status: 500 });
			}
			if (url.pathname === machinePaths.publishWorkspaceArtifact(workspaceId)) {
				return Response.json(
					{
						artifact: {
							id: newId.artifact(),
							lineageKey: "deliverable.txt",
							name: "deliverable.txt",
							version: 1,
							parentArtifactId: null,
							source: {
								kind: "file",
								mediaType: "text/plain",
								bytes: 5,
								sha256: sha256("ready"),
							},
							createdBy: memberId,
							runId: null,
							workspaceId,
						} satisfies RoomArtifact,
					},
					{ status: 201 },
				);
			}
			if (
				url.pathname === machinePaths.completeWorkspaceSync(hostTask.syncId)
			) {
				completed.push(JSON.parse(String(init?.body)));
				return new Response(null, { status: 204 });
			}
			return new Response(null, { status: 404 });
		}),
	});
	assert.deepEqual(hostResult, { ok: true });
	assert.equal(manifestCalls, 0);
	assert.equal(
		readFileSync(join(hostMountDir, "untracked-host-file.txt"), "utf8"),
		"hands-off",
	);
	assert.equal(
		existsSync(join(hostMountDir, "outbox", "deliverable.txt")),
		false,
	);
	assert.deepEqual(completed, [{ ok: true }]);

	// Missing mount reports failure to completeWorkspaceSync.
	const missingTask: MachineSyncTask = {
		syncId: newId.workspaceSync(),
		workspaceId,
		deliveryId,
		backing: { kind: "host-mount", mountName: MountName.parse("missing") },
		direction: "pull",
		remoteRevision: 0,
		artifacts: [],
	};
	const failed = await executeSyncTask({
		serverUrl,
		token,
		task: missingTask,
		workspacesRoot,
		mounts,
		transport: createFetchMachineTransport(async (input, init) => {
			const url = new URL(String(input));
			if (
				url.pathname === machinePaths.completeWorkspaceSync(missingTask.syncId)
			) {
				completed.push(JSON.parse(String(init?.body)));
				return new Response(null, { status: 204 });
			}
			return new Response(null, { status: 404 });
		}),
	});
	assert.equal(failed.ok, false);
	assert.deepEqual(completed[1], {
		ok: false,
		error: "本机挂载 missing 不可用，请检查启动参数 --mount。",
	});

	// remote-desk with direction "both" pulls desk, stages inbox, publishes outbox, pushes local additions, and reports updated remoteRevision.
	const deskWorkspaceId = newId.workspace();
	const deskDir = join(workspacesRoot, deskWorkspaceId);
	mkdirSync(deskDir, { recursive: true });
	writeFileSync(join(deskDir, "local-note.txt"), "from-machine");
	const remoteSeed = new TextEncoder().encode("from-server");
	const inboxSeed = new TextEncoder().encode("room-artifact");
	const inboxArtId = newId.artifact();
	const deskSyncId = newId.workspaceSync();
	let deskRev = 1;
	let deskFiles: WorkspaceFileEntry[] = [
		{
			path: "seed.txt",
			bytes: remoteSeed.byteLength,
			sha256: sha256(remoteSeed),
			mediaType: "text/plain",
		},
	];
	const deskTask: MachineSyncTask = {
		syncId: deskSyncId,
		workspaceId: deskWorkspaceId,
		deliveryId,
		backing: { kind: "remote-desk" },
		direction: "both",
		remoteRevision: 1,
		artifacts: [
			{
				id: inboxArtId,
				lineageKey: "brief.txt",
				name: "brief.txt",
				version: 1,
				mediaType: "text/plain",
				bytes: inboxSeed.byteLength,
				sha256: sha256(inboxSeed),
			},
		],
	};
	const deskCompleted: unknown[] = [];
	const deskResult = await executeSyncTask({
		serverUrl,
		token,
		task: deskTask,
		workspacesRoot,
		mounts: [],
		transport: createFetchMachineTransport(async (input, init) => {
			const url = new URL(String(input));
			const method = init?.method ?? "GET";
			if (
				method === "GET" &&
				url.pathname === machinePaths.workspaceManifest(deskWorkspaceId)
			) {
				return Response.json({
					workspaceId: deskWorkspaceId,
					revision: deskRev,
					files: deskFiles,
					updatedAt: "2026-12-05T10:00:00.000Z",
				} satisfies WorkspaceManifest);
			}
			if (
				method === "GET" &&
				url.pathname ===
					machinePaths.downloadWorkspaceBlob(
						deskWorkspaceId,
						sha256(remoteSeed),
					)
			) {
				return new Response(Uint8Array.from(remoteSeed), { status: 200 });
			}
			if (
				method === "GET" &&
				url.pathname ===
					machinePaths.downloadWorkspaceArtifact(deskWorkspaceId, inboxArtId)
			) {
				return new Response(Uint8Array.from(inboxSeed), { status: 200 });
			}
			if (
				method === "PUT" &&
				url.pathname ===
					machinePaths.uploadWorkspaceBlob(
						deskWorkspaceId,
						sha256("from-machine"),
					)
			) {
				return Response.json(
					{ sha256: sha256("from-machine"), bytes: 12 },
					{ status: 201 },
				);
			}
			if (
				method === "POST" &&
				url.pathname === machinePaths.commitWorkspaceManifest(deskWorkspaceId)
			) {
				const body = JSON.parse(String(init?.body)) as {
					expectedRevision: number;
					files: WorkspaceFileEntry[];
				};
				assert.equal(body.expectedRevision, deskRev);
				deskRev += 1;
				deskFiles = body.files;
				return Response.json({
					workspaceId: deskWorkspaceId,
					revision: deskRev,
					files: deskFiles,
					updatedAt: "2026-12-05T10:01:00.000Z",
				} satisfies WorkspaceManifest);
			}
			if (
				method === "POST" &&
				url.pathname === machinePaths.completeWorkspaceSync(deskSyncId)
			) {
				deskCompleted.push(JSON.parse(String(init?.body)));
				return new Response(null, { status: 204 });
			}
			return new Response(null, { status: 404 });
		}),
	});
	assert.deepEqual(deskResult, { ok: true, remoteRevision: 2 });
	assert.deepEqual(deskCompleted, [{ ok: true, remoteRevision: 2 }]);
	assert.equal(readFileSync(join(deskDir, "seed.txt"), "utf8"), "from-server");
	assert.equal(
		readFileSync(join(deskDir, "inbox", "brief.txt"), "utf8"),
		"room-artifact",
	);
	assert.deepEqual(
		deskFiles.map((f) => f.path),
		["local-note.txt", "seed.txt"],
	);
});

const startMockServer = async (app: Hono) => {
	const ready = Promise.withResolvers<number>();
	const server = serve(
		{ fetch: app.fetch, hostname: "127.0.0.1", port: 0 },
		(info) => ready.resolve(info.port),
	);
	const port = await ready.promise;
	return {
		url: `http://127.0.0.1:${port}`,
		close: async () => {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				if ("closeAllConnections" in server) server.closeAllConnections();
			});
		},
	};
};

test("runMachine sends declared mounts on heartbeat, runs pre/post workspace sync around jobs, and enforces per-workspace locking while keeping distinct workspaces parallel", async (t) => {
	const workspacesRoot = tempDir();
	const mountDir = tempDir();
	const mountName = MountName.parse("studio");
	const mounts = [{ name: mountName, label: "Studio", rootPath: mountDir }];

	const wsRemote = newId.workspace();
	const wsParallelA = newId.workspace();
	const wsParallelB = newId.workspace();
	const wsMissingMount = newId.workspace();
	const wsValidMount = newId.workspace();
	const runRemote = newId.run();
	const runParallelA = newId.run();
	const runParallelB = newId.run();
	const runMissingMount = newId.run();
	const runValidMount = newId.run();
	const syncOnRemote = newId.workspaceSync();
	const deliveryId = newId.delivery();
	const memberId = newId.member();

	const initialDeskBytes = new TextEncoder().encode("initial-desk");
	const initialInboxBytes = new TextEncoder().encode("initial-inbox");
	const extraArtifactBytes = new TextEncoder().encode("extra-artifact");
	const initialArtId = newId.artifact();
	const extraArtId = newId.artifact();

	const blobs = new Map<string, Uint8Array>([
		[sha256(initialDeskBytes), initialDeskBytes],
	]);
	let remoteRev = 1;
	let remoteFiles: WorkspaceFileEntry[] = [
		{
			path: "doc.txt",
			bytes: initialDeskBytes.byteLength,
			sha256: sha256(initialDeskBytes),
			mediaType: "text/plain",
		},
	];
	const eventsLog: string[] = [];
	const heartbeats: MachineHeartbeatRequest[] = [];
	const results = new Map<string, MachineResultRequest>();
	const completedSyncs: { syncId: string; body: unknown }[] = [];

	let pullIndex = 0;
	const queuedJobs: MachineJob[] = [
		{
			runId: runRemote,
			prompt: "edit desk and publish",
			systemPrompt: "",
			workspace: {
				id: wsRemote,
				backing: { kind: "remote-desk" },
				syncMode: "auto",
				pullBeforeRun: true,
				pushAfterRun: true,
				remoteRevision: 1,
				artifacts: [
					{
						id: initialArtId,
						lineageKey: "brief.txt",
						name: "brief.txt",
						version: 1,
						mediaType: "text/plain",
						bytes: initialInboxBytes.byteLength,
						sha256: sha256(initialInboxBytes),
					},
				],
			},
			agent: {
				runner: "claude-code",
				model: "claude-haiku-5-5",
				permissions: defaultClaudePermissions,
			},
			epoch: 1,
		},
		{
			runId: runMissingMount,
			prompt: "missing mount",
			systemPrompt: "",
			workspace: {
				id: wsMissingMount,
				backing: { kind: "host-mount", mountName: MountName.parse("absent") },
				syncMode: "auto",
				pullBeforeRun: false,
				pushAfterRun: false,
				remoteRevision: 0,
				artifacts: [],
			},
			agent: {
				runner: "claude-code",
				model: "claude-haiku-5-5",
				permissions: defaultClaudePermissions,
			},
			epoch: 1,
		},
		{
			runId: runValidMount,
			prompt: "valid mount",
			systemPrompt: "",
			workspace: {
				id: wsValidMount,
				backing: { kind: "host-mount", mountName },
				syncMode: "auto",
				pullBeforeRun: false,
				pushAfterRun: false,
				remoteRevision: 0,
				artifacts: [],
			},
			agent: {
				runner: "claude-code",
				model: "claude-haiku-5-5",
				permissions: defaultClaudePermissions,
			},
			epoch: 1,
		},
		{
			runId: runParallelA,
			prompt: "parallel-a",
			systemPrompt: "",
			workspace: {
				id: wsParallelA,
				backing: { kind: "remote-desk" },
				syncMode: "manual",
				pullBeforeRun: false,
				pushAfterRun: false,
				remoteRevision: 0,
				artifacts: [],
			},
			agent: {
				runner: "claude-code",
				model: "claude-haiku-5-5",
				permissions: defaultClaudePermissions,
			},
			epoch: 1,
		},
		{
			runId: runParallelB,
			prompt: "parallel-b",
			systemPrompt: "",
			workspace: {
				id: wsParallelB,
				backing: { kind: "remote-desk" },
				syncMode: "manual",
				pullBeforeRun: false,
				pushAfterRun: false,
				remoteRevision: 0,
				artifacts: [],
			},
			agent: {
				runner: "claude-code",
				model: "claude-haiku-5-5",
				permissions: defaultClaudePermissions,
			},
			epoch: 1,
		},
	];
	const queuedSyncTasks: MachineSyncTask[] = [
		{
			syncId: syncOnRemote,
			workspaceId: wsRemote,
			deliveryId,
			backing: { kind: "remote-desk" },
			direction: "pull",
			remoteRevision: 2,
			artifacts: [],
		},
	];

	const app = new Hono();
	app.post(machinePaths.heartbeat, async (c) => {
		const body = (await c.req.json()) as MachineHeartbeatRequest;
		heartbeats.push(body);
		return c.json({
			replaced: false,
			hurry: false,
			leaseTtlMs: 10_000,
			keepRunIds: body.runs.map((r) => r.runId),
			abortRunIds: [],
		});
	});
	app.post(machinePaths.pull, async (c) => {
		pullIndex += 1;
		if (pullIndex === 1) {
			return c.json({
				replaced: false,
				jobs: queuedJobs,
				abortRunIds: [],
				syncTasks: queuedSyncTasks,
			});
		}
		await new Promise((resolve) => setTimeout(resolve, 40));
		return c.json({
			replaced: false,
			jobs: [],
			abortRunIds: [],
			syncTasks: [],
		});
	});
	app.get("/api/machine/workspaces/:workspaceId/manifest", (c) => {
		const id = c.req.param("workspaceId");
		if (id !== wsRemote) return c.body(null, 404);
		eventsLog.push(`manifest:get:rev${remoteRev}`);
		return c.json({
			workspaceId: wsRemote,
			revision: remoteRev,
			files: remoteFiles,
			updatedAt: "2026-12-05T10:00:00.000Z",
		} satisfies WorkspaceManifest);
	});
	app.get("/api/machine/workspaces/:workspaceId/blobs/:hash", (c) => {
		const bytes = blobs.get(c.req.param("hash"));
		if (bytes === undefined) return c.body(null, 404);
		return new Response(Uint8Array.from(bytes), { status: 200 });
	});
	app.put("/api/machine/workspaces/:workspaceId/blobs/:hash", async (c) => {
		const hash = c.req.param("hash");
		const bytes = new Uint8Array(await c.req.arrayBuffer());
		blobs.set(hash, bytes);
		return c.json({ sha256: hash, bytes: bytes.byteLength }, 201);
	});
	app.post("/api/machine/workspaces/:workspaceId/manifest", async (c) => {
		const body = (await c.req.json()) as {
			expectedRevision: number;
			files: WorkspaceFileEntry[];
		};
		assert.equal(body.expectedRevision, remoteRev);
		remoteRev += 1;
		remoteFiles = body.files;
		eventsLog.push(`manifest:commit:rev${remoteRev}`);
		return c.json({
			workspaceId: wsRemote,
			revision: remoteRev,
			files: remoteFiles,
			updatedAt: "2026-12-05T10:01:00.000Z",
		} satisfies WorkspaceManifest);
	});
	app.get("/api/machine/workspaces/:workspaceId/artifacts", (c) => {
		return c.json({
			artifacts: [
				{
					id: extraArtId,
					lineageKey: "extra.txt",
					name: "extra.txt",
					version: 1,
					mediaType: "text/plain",
					bytes: extraArtifactBytes.byteLength,
					sha256: sha256(extraArtifactBytes),
				},
			],
		});
	});
	app.get("/api/machine/workspaces/:workspaceId/artifacts/:artifactId", (c) => {
		const artifactId = c.req.param("artifactId");
		eventsLog.push(`artifact:download:${artifactId}`);
		if (artifactId === initialArtId) {
			return new Response(Uint8Array.from(initialInboxBytes), { status: 200 });
		}
		if (artifactId === extraArtId) {
			return new Response(Uint8Array.from(extraArtifactBytes), { status: 200 });
		}
		return c.body(null, 404);
	});
	app.post("/api/machine/workspaces/:workspaceId/artifacts", async (c) => {
		const name = decodeURIComponent(c.req.header(artifactNameHeader) ?? "");
		const runHeader = c.req.header(artifactRunHeader) ?? null;
		const bodyBytes = new Uint8Array(await c.req.arrayBuffer());
		eventsLog.push(`artifact:publish:${name}`);
		return c.json(
			{
				artifact: {
					id: newId.artifact(),
					lineageKey: name,
					name,
					version: 1,
					parentArtifactId: null,
					source: {
						kind: "file",
						mediaType:
							c.req.header("content-type") ?? "application/octet-stream",
						bytes: bodyBytes.byteLength,
						sha256: sha256(bodyBytes),
					},
					createdBy: memberId,
					runId: runHeader as typeof runRemote | null,
					workspaceId: wsRemote,
				} satisfies RoomArtifact,
			},
			201,
		);
	});
	app.post("/api/machine/workspace-syncs/:syncId/complete", async (c) => {
		const syncId = c.req.param("syncId");
		const body = await c.req.json();
		eventsLog.push(`sync:complete:${syncId}`);
		completedSyncs.push({ syncId, body });
		return c.body(null, 204);
	});
	app.post("/api/machine/jobs/:runId/result", async (c) => {
		const runId = c.req.param("runId");
		const body = (await c.req.json()) as MachineResultRequest;
		eventsLog.push(`job:result:${runId}`);
		results.set(runId, body);
		return c.body(null, 204);
	});

	const server = await startMockServer(app);
	t.after(() => server.close());

	let parallelActive = 0;
	let parallelPeak = 0;
	let bothParallelArrived = () => {};
	const parallelBarrier = new Promise<void>((resolve) => {
		bothParallelArrived = resolve;
	});

	const stopping = new AbortController();
	const machineDone = runMachine({
		serverUrl: server.url,
		token,
		workspacesRoot,
		mounts,
		probe: async () => readyReport(),
		retryDelaysMs: [5, 5],
		childrenDir: workspacesRoot,
		log: createLogger(() => {}),
		signal: stopping.signal,
		runners: {
			"claude-code": async (request) => {
				if (request.prompt === "edit desk and publish") {
					eventsLog.push("runner:start:remote");
					assert.equal(
						readFileSync(join(request.workspace.rootPath, "doc.txt"), "utf8"),
						"initial-desk",
					);
					assert.equal(
						readFileSync(
							join(request.workspace.inboxPath, "brief.txt"),
							"utf8",
						),
						"initial-inbox",
					);
					await new Promise((resolve) => setTimeout(resolve, 40));
					writeFileSync(
						join(request.workspace.rootPath, "doc.txt"),
						"updated-desk",
					);
					writeFileSync(
						join(request.workspace.outboxPath, "result.txt"),
						"deliverable",
					);
					eventsLog.push("runner:end:remote");
					return {
						reply:
							'Done.\n\n```pupa-sync\n{"pullArtifacts":["' +
							extraArtId +
							'"]}\n```',
					};
				}
				if (request.prompt === "valid mount") {
					assert.equal(request.workspace.rootPath, mountDir);
					return { reply: `Ran in ${request.workspace.rootPath}/file.txt` };
				}
				if (
					request.prompt === "parallel-a" ||
					request.prompt === "parallel-b"
				) {
					parallelActive += 1;
					parallelPeak = Math.max(parallelPeak, parallelActive);
					if (parallelActive === 2) bothParallelArrived();
					await parallelBarrier;
					parallelActive -= 1;
					return { reply: request.prompt };
				}
				return { reply: "ok" };
			},
		},
	});
	t.after(async () => {
		stopping.abort();
		await machineDone.catch(() => {});
	});

	const deadline = Date.now() + 5_000;
	while (results.size < 5 || completedSyncs.length < 1) {
		assert.ok(Date.now() < deadline, "timed out waiting for jobs and sync");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	stopping.abort();
	await machineDone;

	// Heartbeat declared mounts without exposing host paths.
	assert.ok(heartbeats.length > 0);
	assert.deepEqual(heartbeats[0]?.mounts, [
		{ name: mountName, label: "Studio" },
	]);
	assert.equal(JSON.stringify(heartbeats).includes(mountDir), false);

	// Parallel jobs on distinct workspaces ran concurrently.
	assert.equal(parallelPeak, 2);

	// Missing mount failed with the localized unavailable message.
	assert.deepEqual(results.get(runMissingMount), {
		kind: "failed",
		failure: {
			reason: "agent",
			detail: "本机挂载 absent 不可用，请检查启动参数 --mount。",
		},
		epoch: 1,
	});

	// Valid mount scrubbed host path from reply.
	assert.deepEqual(results.get(runValidMount), {
		kind: "replied",
		reply: "Ran in ./file.txt",
		epoch: 1,
	});

	// Post-run outbox publish and desk commit happened BEFORE job result and BEFORE the queued standalone sync on wsRemote.
	const publishIdx = eventsLog.indexOf("artifact:publish:result.txt");
	const commitIdx = eventsLog.indexOf("manifest:commit:rev2");
	const resultIdx = eventsLog.indexOf(`job:result:${runRemote}`);
	const syncCompleteIdx = eventsLog.indexOf(`sync:complete:${syncOnRemote}`);
	assert.ok(
		publishIdx !== -1 &&
			commitIdx !== -1 &&
			resultIdx !== -1 &&
			syncCompleteIdx !== -1,
	);
	assert.ok(publishIdx < resultIdx, "outbox published before reply result");
	assert.ok(commitIdx < resultIdx, "desk committed before reply result");
	assert.ok(
		commitIdx < syncCompleteIdx,
		"standalone sync serialized after job post-run sync",
	);
	assert.deepEqual(completedSyncs, [
		{ syncId: syncOnRemote, body: { ok: true, remoteRevision: 2 } },
	]);
	// Outbox was cleared after publish and remote desk updated on server.
	assert.equal(
		existsSync(join(workspacesRoot, wsRemote, "outbox", "result.txt")),
		false,
	);
	assert.equal(remoteRev, 2);
	assert.equal(
		readFileSync(join(workspacesRoot, wsRemote, "doc.txt"), "utf8"),
		"updated-desk",
	);
	// Post-run pupa-sync pullArtifacts ran and downloaded extra.txt before reporting result.
	const extraDownloadIdx = eventsLog.indexOf(`artifact:download:${extraArtId}`);
	assert.ok(extraDownloadIdx !== -1 && extraDownloadIdx < resultIdx);
});

test("pullRemoteDesk and stageRoomArtifacts handle file-to-directory and directory-to-file path transitions cleanly", async () => {
	const root = tempDir();
	const workspaceId = newId.workspace();
	const ws = ensureExecutionWorkspace(
		executionWorkspace({ id: workspaceId, rootPath: join(root, workspaceId) }),
	);
	const fileBytes = new TextEncoder().encode("top-level-foo");
	const nestedBytes = new TextEncoder().encode("nested-foo-bar");
	const blobs = new Map<string, Uint8Array>([
		[sha256(fileBytes), fileBytes],
		[sha256(nestedBytes), nestedBytes],
	]);
	let remoteFiles: WorkspaceFileEntry[] = [
		{
			path: "foo",
			bytes: fileBytes.byteLength,
			sha256: sha256(fileBytes),
			mediaType: "text/plain",
		},
	];
	let revision = 1;

	const mockFetch: typeof fetch = async (input) => {
		const url = new URL(String(input));
		if (url.pathname === machinePaths.workspaceManifest(workspaceId)) {
			return Response.json({
				workspaceId,
				revision,
				files: remoteFiles,
				updatedAt: "2026-12-05T12:00:00.000Z",
			} satisfies WorkspaceManifest);
		}
		if (
			url.pathname.startsWith(`/api/machine/workspaces/${workspaceId}/blobs/`)
		) {
			const hash = url.pathname.split("/").pop() ?? "";
			const data = blobs.get(hash);
			if (data !== undefined) {
				return new Response(Uint8Array.from(data), { status: 200 });
			}
		}
		if (
			url.pathname.startsWith(
				`/api/machine/workspaces/${workspaceId}/artifacts/`,
			)
		) {
			const id = url.pathname.split("/").pop() ?? "";
			const data = id === artFile.id ? fileBytes : nestedBytes;
			return new Response(Uint8Array.from(data), { status: 200 });
		}
		return new Response(null, { status: 404 });
	};

	// Step 1: Desk pulls file "foo".
	await pullRemoteDesk({
		serverUrl,
		token,
		workspaceId,
		executionWs: ws,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.equal(readFileSync(join(ws.rootPath, "foo"), "utf8"), "top-level-foo");

	// Step 2: Remote replaces "foo" with "foo/bar".
	revision = 2;
	remoteFiles = [
		{
			path: "foo/bar",
			bytes: nestedBytes.byteLength,
			sha256: sha256(nestedBytes),
			mediaType: "text/plain",
		},
	];
	await pullRemoteDesk({
		serverUrl,
		token,
		workspaceId,
		executionWs: ws,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.equal(
		readFileSync(join(ws.rootPath, "foo", "bar"), "utf8"),
		"nested-foo-bar",
	);

	// Step 3: Remote replaces "foo/bar" back with file "foo".
	revision = 3;
	remoteFiles = [
		{
			path: "foo",
			bytes: fileBytes.byteLength,
			sha256: sha256(fileBytes),
			mediaType: "text/plain",
		},
	];
	await pullRemoteDesk({
		serverUrl,
		token,
		workspaceId,
		executionWs: ws,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.equal(readFileSync(join(ws.rootPath, "foo"), "utf8"), "top-level-foo");

	// Same transitions for stageRoomArtifacts inside inbox/.
	const artFile: JobArtifactInput = {
		id: newId.artifact(),
		lineageKey: "foo",
		name: "foo",
		version: 1,
		mediaType: "text/plain",
		bytes: fileBytes.byteLength,
		sha256: sha256(fileBytes),
	};
	const artNested: JobArtifactInput = {
		id: newId.artifact(),
		lineageKey: "foo/bar",
		name: "foo/bar",
		version: 1,
		mediaType: "text/plain",
		bytes: nestedBytes.byteLength,
		sha256: sha256(nestedBytes),
	};

	await stageRoomArtifacts({
		serverUrl,
		token,
		workspaceId,
		artifacts: [artFile],
		executionWs: ws,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.equal(
		readFileSync(join(ws.inboxPath, "foo"), "utf8"),
		"top-level-foo",
	);

	await stageRoomArtifacts({
		serverUrl,
		token,
		workspaceId,
		artifacts: [artNested],
		executionWs: ws,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.equal(
		readFileSync(join(ws.inboxPath, "foo", "bar"), "utf8"),
		"nested-foo-bar",
	);

	await stageRoomArtifacts({
		serverUrl,
		token,
		workspaceId,
		artifacts: [artFile],
		executionWs: ws,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.equal(
		readFileSync(join(ws.inboxPath, "foo"), "utf8"),
		"top-level-foo",
	);

	// Simultaneously staging both "foo" and "foo/bar" disambiguates "foo" cleanly.
	const simultaneous = await stageRoomArtifacts({
		serverUrl,
		token,
		workspaceId,
		artifacts: [artFile, artNested],
		executionWs: ws,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.equal(simultaneous.staged, 2);
	assert.equal(
		readFileSync(join(ws.inboxPath, "foo", "bar"), "utf8"),
		"nested-foo-bar",
	);
	assert.equal(
		readFileSync(join(ws.inboxPath, `foo__v1_${artFile.id}`), "utf8"),
		"top-level-foo",
	);

	// Symlinked outbox root is never read, published, or unlinked.
	const externalDir = tempDir();
	const externalFile = join(externalDir, "secret.txt");
	writeFileSync(externalFile, "untouched-secret");
	rmSync(ws.outboxPath, { recursive: true, force: true });
	symlinkSync(externalDir, ws.outboxPath);
	let publishCalls = 0;
	const published = await publishOutboxArtifacts({
		serverUrl,
		token,
		workspaceId,
		executionWs: ws,
		transport: createFetchMachineTransport(async () => {
			publishCalls += 1;
			return new Response(null, { status: 500 });
		}),
	});
	assert.deepEqual(published, []);
	assert.equal(publishCalls, 0);
	assert.equal(readFileSync(externalFile, "utf8"), "untouched-secret");

	// Symlinked inbox root is rejected before any cleanup or download.
	rmSync(ws.inboxPath, { recursive: true, force: true });
	symlinkSync(externalDir, ws.inboxPath);
	await assert.rejects(
		stageRoomArtifacts({
			serverUrl,
			token,
			workspaceId,
			artifacts: [],
			executionWs: ws,
			transport: createFetchMachineTransport(mockFetch),
		}),
		/symlink/,
	);
	assert.equal(readFileSync(externalFile, "utf8"), "untouched-secret");
	await assert.rejects(
		stageRoomArtifacts({
			serverUrl,
			token,
			workspaceId,
			artifacts: [artFile],
			executionWs: ws,
			transport: createFetchMachineTransport(mockFetch),
		}),
		/symlink/,
	);
	assert.equal(readFileSync(externalFile, "utf8"), "untouched-secret");
});

test("pushRemoteDesk refuses incomplete scans and leaves the remote manifest untouched", async () => {
	const root = tempDir();
	const workspaceId = newId.workspace();
	const ws = ensureExecutionWorkspace(
		executionWorkspace({ id: workspaceId, rootPath: join(root, workspaceId) }),
	);
	writeFileSync(join(ws.rootPath, "a.txt"), "aaaa");
	writeFileSync(join(ws.rootPath, "b.txt"), "bbbb");
	let commitAttempts = 0;
	const mockFetch: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		if (
			(init?.method ?? "GET") === "POST" &&
			url.pathname === machinePaths.commitWorkspaceManifest(workspaceId)
		) {
			commitAttempts += 1;
		}
		return Response.json({
			workspaceId,
			revision: 1,
			files: [],
			updatedAt: "2026-12-05T12:00:00.000Z",
		} satisfies WorkspaceManifest);
	};

	await assert.rejects(
		pushRemoteDesk({
			serverUrl,
			token,
			workspaceId,
			executionWs: ws,
			scanOptions: { maxFiles: 1 },
			transport: createFetchMachineTransport(mockFetch),
		}),
		WorkspaceScanLimitError,
	);
	await assert.rejects(
		pushRemoteDesk({
			serverUrl,
			token,
			workspaceId,
			executionWs: ws,
			scanOptions: { maxBytes: 3 },
			transport: createFetchMachineTransport(mockFetch),
		}),
		WorkspaceScanLimitError,
	);
	await assert.rejects(
		pushRemoteDesk({
			serverUrl,
			token,
			workspaceId,
			executionWs: ws,
			scanOptions: { maxTotalBytes: 5 },
			transport: createFetchMachineTransport(mockFetch),
		}),
		WorkspaceScanLimitError,
	);
	assert.equal(commitAttempts, 0);
});

test("executeSyncTask fetches the full artifact list when inline artifacts hit the 200 cap", async () => {
	const root = tempDir();
	const workspaceId = newId.workspace();
	const deliveryId = newId.delivery();
	const syncId = newId.workspaceSync();
	const allArtifacts: JobArtifactInput[] = [];
	const bodies = new Map<string, string>();
	for (let i = 1; i <= inlineJobArtifactsLimit + 5; i += 1) {
		const id = newId.artifact();
		const body = `artifact-body-${i}`;
		bodies.set(id, body);
		allArtifacts.push({
			id,
			lineageKey: `item-${String(i).padStart(3, "0")}.txt`,
			name: `item-${String(i).padStart(3, "0")}.txt`,
			version: 1,
			mediaType: "text/plain",
			bytes: Buffer.byteLength(body),
			sha256: sha256(body),
		});
	}
	let listFetches = 0;
	let completedOk = false;
	const mockFetch: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";
		if (
			method === "GET" &&
			url.pathname === machinePaths.workspaceManifest(workspaceId)
		) {
			return Response.json({
				workspaceId,
				revision: 0,
				files: [],
				updatedAt: "2026-12-05T12:00:00.000Z",
			} satisfies WorkspaceManifest);
		}
		if (
			method === "GET" &&
			url.pathname === machinePaths.workspaceArtifacts(workspaceId)
		) {
			listFetches += 1;
			return Response.json({ artifacts: allArtifacts });
		}
		if (
			method === "POST" &&
			url.pathname === machinePaths.completeWorkspaceSync(syncId)
		) {
			completedOk = true;
			return Response.json({ ok: true });
		}
		for (const artifact of allArtifacts) {
			if (
				method === "GET" &&
				url.pathname ===
					machinePaths.downloadWorkspaceArtifact(workspaceId, artifact.id)
			) {
				return new Response(bodies.get(artifact.id), {
					status: 200,
					headers: { "content-type": "text/plain" },
				});
			}
		}
		return new Response("not found", { status: 404 });
	};

	const result = await executeSyncTask({
		serverUrl,
		token,
		task: {
			syncId,
			workspaceId,
			deliveryId,
			backing: { kind: "remote-desk" },
			direction: "pull",
			remoteRevision: 0,
			artifacts: allArtifacts.slice(0, inlineJobArtifactsLimit),
		},
		workspacesRoot: root,
		mounts: [],
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.equal(result.ok, true);
	assert.equal(completedOk, true);
	assert.equal(listFetches, 1);
	const lastArtifact = allArtifacts.at(-1);
	assert.ok(lastArtifact);
	assert.equal(
		readFileSync(join(root, workspaceId, "inbox", lastArtifact.name), "utf8"),
		`artifact-body-${inlineJobArtifactsLimit + 5}`,
	);
});

test("pushRemoteDesk and executeSyncTask(push) reject uninitialized local remote-desk when remoteRevision > 0", async () => {
	const root = tempDir();
	const workspaceId = newId.workspace();
	const deliveryId = newId.delivery();
	const syncId = newId.workspaceSync();
	let commitAttempts = 0;
	let completedBody: unknown;
	const remoteSeed = Buffer.from("existing-remote-work", "utf8");
	const mockFetch: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";
		if (
			method === "GET" &&
			url.pathname === machinePaths.workspaceManifest(workspaceId)
		) {
			return Response.json({
				workspaceId,
				revision: 3,
				files: [
					{
						path: "important.txt",
						bytes: remoteSeed.byteLength,
						sha256: sha256(remoteSeed),
						mediaType: "text/plain",
					},
				],
				updatedAt: "2026-12-05T12:00:00.000Z",
			} satisfies WorkspaceManifest);
		}
		if (
			method === "POST" &&
			url.pathname === machinePaths.commitWorkspaceManifest(workspaceId)
		) {
			commitAttempts += 1;
			return Response.json({ ok: true });
		}
		if (
			method === "POST" &&
			url.pathname === machinePaths.completeWorkspaceSync(syncId)
		) {
			completedBody = JSON.parse(String(init?.body));
			return Response.json({ ok: true });
		}
		return new Response("not found", { status: 404 });
	};

	const coldRoot = join(root, workspaceId);
	const syncResult = await executeSyncTask({
		serverUrl,
		token,
		task: {
			syncId,
			workspaceId,
			deliveryId,
			backing: { kind: "remote-desk" },
			direction: "push",
			remoteRevision: 3,
			artifacts: [],
		},
		workspacesRoot: root,
		mounts: [],
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.equal(syncResult.ok, false);
	assert.equal(existsSync(coldRoot), false);
	assert.equal(commitAttempts, 0);
	assert.equal((completedBody as { ok?: boolean } | undefined)?.ok, false);

	// Even if a directory exists without synced-manifest.json (e.g. created by a
	// manual run before pulling), pushRemoteDesk must refuse until pulled.
	const unpulledWs = ensureExecutionWorkspace(
		executionWorkspace({ id: workspaceId, rootPath: coldRoot }),
	);
	writeFileSync(join(unpulledWs.rootPath, "draft.txt"), "local-draft");
	await assert.rejects(
		pushRemoteDesk({
			serverUrl,
			token,
			workspaceId,
			executionWs: unpulledWs,
			transport: createFetchMachineTransport(mockFetch),
		}),
		WorkspaceDeskNotInitializedError,
	);
	assert.equal(commitAttempts, 0);
});

test("workspaceLockKey and runMachine serialize distinct workspaces sharing one canonical host mount", async () => {
	const root = tempDir();
	const realMountDir = join(root, "shared-mount");
	mkdirSync(realMountDir, { recursive: true });
	const aliasMountDir = join(root, "alias-link");
	symlinkSync(realMountDir, aliasMountDir);

	const mounts = [
		{
			name: MountName.parse("shared"),
			label: "Shared",
			rootPath: realMountDir,
		},
		{
			name: MountName.parse("shared-alias"),
			label: "Alias",
			rootPath: aliasMountDir,
		},
	];
	const wsA = newId.workspace();
	const wsB = newId.workspace();
	const keyA = workspaceLockKey({
		workspaceId: wsA,
		backing: { kind: "host-mount", mountName: MountName.parse("shared") },
		workspacesRoot: join(root, "ws"),
		mounts,
	});
	const keyB = workspaceLockKey({
		workspaceId: wsB,
		backing: { kind: "host-mount", mountName: MountName.parse("shared-alias") },
		workspacesRoot: join(root, "ws"),
		mounts,
	});
	assert.equal(keyA, keyB);

	// Verify runMachine serializes a job on wsA and a standalone sync on wsB
	// pointing at the same canonical directory.
	const deliveryId = newId.delivery();
	const runA = newId.run();
	const syncB = newId.workspaceSync();
	const order: string[] = [];
	let releaseRunA!: () => void;
	const runAGate = new Promise<void>((resolve) => {
		releaseRunA = resolve;
	});
	let runAStarted!: () => void;
	const runAEntered = new Promise<void>((resolve) => {
		runAStarted = resolve;
	});
	let pullCount = 0;
	let syncCompleted!: () => void;
	const syncDone = new Promise<void>((resolve) => {
		syncCompleted = resolve;
	});
	let jobFinished!: () => void;
	const jobDone = new Promise<void>((resolve) => {
		jobFinished = resolve;
	});

	const app = new Hono();
	app.post(machinePaths.heartbeat, async (c) => {
		const body = (await c.req.json()) as MachineHeartbeatRequest;
		return c.json({
			replaced: false,
			hurry: false,
			leaseTtlMs: 10_000,
			keepRunIds: body.runs.map((r) => r.runId),
			abortRunIds: [],
		});
	});
	app.post(machinePaths.pull, async (c) => {
		pullCount += 1;
		if (pullCount === 1) {
			return c.json({
				replaced: false,
				jobs: [
					{
						runId: runA,
						prompt: "run-on-shared-mount",
						systemPrompt: "",
						workspace: {
							id: wsA,
							backing: {
								kind: "host-mount",
								mountName: MountName.parse("shared"),
							},
							syncMode: "manual",
							pullBeforeRun: false,
							pushAfterRun: false,
							remoteRevision: 0,
							artifacts: [],
						},
						agent: {
							runner: "claude-code",
							model: "claude-haiku-5-5",
							permissions: defaultClaudePermissions,
						},
						epoch: 1,
					} satisfies MachineJob,
				],
				abortRunIds: [],
				syncTasks: [],
			});
		}
		if (pullCount === 2) {
			await runAEntered;
			return c.json({
				replaced: false,
				jobs: [],
				abortRunIds: [],
				syncTasks: [
					{
						syncId: syncB,
						workspaceId: wsB,
						deliveryId,
						backing: {
							kind: "host-mount",
							mountName: MountName.parse("shared-alias"),
						},
						direction: "pull",
						remoteRevision: 0,
						artifacts: [],
					} satisfies MachineSyncTask,
				],
			});
		}
		await new Promise((resolve) => setTimeout(resolve, 40));
		return c.json({
			replaced: false,
			jobs: [],
			abortRunIds: [],
			syncTasks: [],
		});
	});
	app.post("/api/machine/jobs/:runId/result", async (c) => {
		jobFinished();
		return c.json({ ok: true });
	});
	app.post("/api/machine/workspace-syncs/:syncId/complete", async (c) => {
		order.push("syncB:complete");
		syncCompleted();
		return c.json({ ok: true });
	});

	const server = await startMockServer(app);
	const stop = new AbortController();
	const machineDone = runMachine({
		serverUrl: server.url,
		token,
		workspacesRoot: join(root, "ws"),
		childrenDir: join(root, "ws"),
		mounts,
		probe: async () => readyReport(),
		retryDelaysMs: [5, 5],
		runners: {
			"claude-code": async () => {
				order.push("runA:start");
				runAStarted();
				await runAGate;
				order.push("runA:end");
				return { reply: "done" };
			},
		},
		log: createLogger(() => {}),
		signal: stop.signal,
		maxJobs: 4,
	});
	try {
		await runAEntered;
		// Let pull #2 deliver syncB while runA is still active.
		await new Promise((resolve) => setTimeout(resolve, 80));
		assert.deepEqual(order, ["runA:start"]);
		releaseRunA();
		await Promise.all([jobDone, syncDone]);
		assert.deepEqual(order, ["runA:start", "runA:end", "syncB:complete"]);
	} finally {
		stop.abort();
		await machineDone;
		await server.close();
	}
});

test("publishOutboxArtifacts preserves outbox files modified while publication is in flight", async () => {
	const root = tempDir();
	const workspaceId = newId.workspace();
	const ws = ensureExecutionWorkspace(
		executionWorkspace({ id: workspaceId, rootPath: join(root, workspaceId) }),
	);
	const outFile = join(ws.outboxPath, "report.txt");
	writeFileSync(outFile, "v1-content");
	const modified = new Date("2026-01-01T00:00:00Z");
	utimesSync(outFile, modified, modified);
	let uploadedBody = "";
	const mockFetch: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		if (
			(init?.method ?? "GET") === "POST" &&
			url.pathname === machinePaths.publishWorkspaceArtifact(workspaceId)
		) {
			uploadedBody = Buffer.from(
				await new Response(init?.body).arrayBuffer(),
			).toString("utf8");
			// External editor replaces the file with v2 while v1 upload is in flight.
			writeFileSync(outFile, "v2-content");
			utimesSync(outFile, modified, modified);
			return Response.json(
				{
					artifact: {
						id: newId.artifact(),
						lineageKey: "report.txt",
						name: "report.txt",
						version: 1,
						parentArtifactId: null,
						source: {
							kind: "file",
							mediaType: "text/plain",
							bytes: Buffer.byteLength(uploadedBody),
							sha256: sha256(uploadedBody),
						},
						createdBy: newId.member(),
						runId: null,
						workspaceId,
					} satisfies RoomArtifact,
				},
				{ status: 201 },
			);
		}
		return new Response("not found", { status: 404 });
	};

	const published = await publishOutboxArtifacts({
		serverUrl,
		token,
		workspaceId,
		executionWs: ws,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.equal(published.length, 1);
	assert.equal(uploadedBody, "v1-content");
	assert.equal(existsSync(outFile), true);
	assert.equal(readFileSync(outFile, "utf8"), "v2-content");
});

test("publishOutboxArtifacts sends stable idempotency key and run epoch across retries", async () => {
	const root = tempDir();
	const workspaceId = newId.workspace();
	const runId = newId.run();
	const ws = ensureExecutionWorkspace(
		executionWorkspace({ id: workspaceId, rootPath: join(root, workspaceId) }),
	);
	writeFileSync(join(ws.outboxPath, "deliverable.txt"), "payload");

	const seenKeys: string[] = [];
	const seenEpochs: string[] = [];
	let attempts = 0;
	const mockFetch: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		if (
			(init?.method ?? "GET") === "POST" &&
			url.pathname === machinePaths.publishWorkspaceArtifact(workspaceId)
		) {
			attempts += 1;
			const headers = new Headers(init?.headers);
			seenKeys.push(headers.get(machineIdempotencyKeyHeader) ?? "");
			seenEpochs.push(headers.get(machineRunEpochHeader) ?? "");
			if (attempts === 1) {
				return new Response("transient gateway timeout", { status: 503 });
			}
			return Response.json(
				{
					artifact: {
						id: newId.artifact(),
						lineageKey: "deliverable.txt",
						name: "deliverable.txt",
						version: 1,
						parentArtifactId: null,
						source: {
							kind: "file",
							mediaType: "text/plain",
							bytes: 7,
							sha256: sha256("payload"),
						},
						createdBy: newId.member(),
						runId,
						workspaceId,
					} satisfies RoomArtifact,
				},
				{ status: 201 },
			);
		}
		return new Response("not found", { status: 404 });
	};

	await assert.rejects(
		publishOutboxArtifacts({
			serverUrl,
			token,
			workspaceId,
			runId,
			runEpoch: 3,
			executionWs: ws,
			transport: createFetchMachineTransport(mockFetch),
		}),
	);
	const published = await publishOutboxArtifacts({
		serverUrl,
		token,
		workspaceId,
		runId,
		runEpoch: 3,
		executionWs: ws,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.equal(published.length, 1);
	assert.equal(seenKeys.length, 2);
	assert.ok(seenKeys[0] && seenKeys[0] === seenKeys[1]);
	assert.deepEqual(seenEpochs, ["3", "3"]);

	// Paths longer than 160 chars must fail both pushRemoteDesk and
	// publishOutboxArtifacts with WorkspaceScanLimitError (invalid-path).
	const deepRel = join("d".repeat(60), "e".repeat(60), "f".repeat(60));
	mkdirSync(join(ws.outboxPath, deepRel), { recursive: true });
	writeFileSync(join(ws.outboxPath, deepRel, "nested.txt"), "x");
	await assert.rejects(
		publishOutboxArtifacts({
			serverUrl,
			token,
			workspaceId,
			executionWs: ws,
			transport: createFetchMachineTransport(mockFetch),
		}),
		WorkspaceScanLimitError,
	);
	mkdirSync(join(ws.rootPath, deepRel), { recursive: true });
	writeFileSync(join(ws.rootPath, deepRel, "nested.txt"), "x");
	await assert.rejects(
		pushRemoteDesk({
			serverUrl,
			token,
			workspaceId,
			executionWs: ws,
			transport: createFetchMachineTransport(mockFetch),
		}),
		WorkspaceScanLimitError,
	);
});

test("pushRemoteDesk and pullRemoteDesk preserve executable bits across fresh caches and mode-only toggles", async (t) => {
	if (process.platform === "win32") {
		t.skip("POSIX executable bits are not supported on win32");
		return;
	}
	const workspaceId = newId.workspace();
	const sourceWs = ensureExecutionWorkspace(
		executionWorkspace({ id: workspaceId, rootPath: join(tempDir(), "src") }),
	);
	const targetWs = ensureExecutionWorkspace(
		executionWorkspace({ id: workspaceId, rootPath: join(tempDir(), "dst") }),
	);

	const scriptPath = join(sourceWs.rootPath, "build.sh");
	const readmePath = join(sourceWs.rootPath, "README.md");
	writeFileSync(scriptPath, "#!/bin/sh\necho ok\n", { mode: 0o755 });
	chmodSync(scriptPath, 0o755);
	writeFileSync(readmePath, "# Readme\n", { mode: 0o644 });
	chmodSync(readmePath, 0o644);

	let revision = 0;
	let remoteFiles: WorkspaceFileEntry[] = [];
	const blobs = new Map<string, Uint8Array>();
	let blobDownloads = 0;

	const mockFetch: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";
		if (
			url.pathname === machinePaths.workspaceManifest(workspaceId) &&
			method === "GET"
		) {
			return Response.json({
				workspaceId,
				revision,
				files: remoteFiles,
				updatedAt: "2026-04-01T00:00:00.000Z",
			} satisfies WorkspaceManifest);
		}
		if (
			url.pathname === machinePaths.workspaceManifest(workspaceId) &&
			method === "POST"
		) {
			const body = JSON.parse(String(init?.body ?? "{}")) as {
				expectedRevision: number;
				files: WorkspaceFileEntry[];
			};
			assert.equal(body.expectedRevision, revision);
			revision += 1;
			remoteFiles = body.files;
			return Response.json({
				workspaceId,
				revision,
				files: remoteFiles,
				updatedAt: "2026-04-01T00:00:00.000Z",
			} satisfies WorkspaceManifest);
		}
		if (
			url.pathname.startsWith(
				`/api/machine/workspaces/${workspaceId}/blobs/`,
			) &&
			method === "PUT"
		) {
			const hash = url.pathname.split("/").pop() ?? "";
			const body = init?.body;
			const bytes =
				body instanceof Uint8Array
					? Uint8Array.from(body)
					: new Uint8Array(await new Response(body).arrayBuffer());
			assert.equal(sha256(bytes), hash);
			blobs.set(hash, bytes);
			return Response.json(
				{ sha256: hash, bytes: bytes.byteLength },
				{ status: 201 },
			);
		}
		if (
			url.pathname.startsWith(
				`/api/machine/workspaces/${workspaceId}/blobs/`,
			) &&
			method === "GET"
		) {
			blobDownloads += 1;
			const hash = url.pathname.split("/").pop() ?? "";
			const data = blobs.get(hash);
			if (data !== undefined) {
				return new Response(Uint8Array.from(data), { status: 200 });
			}
		}
		return new Response(null, { status: 404 });
	};

	// Push initial desk with executable build.sh and regular README.md.
	const pushed1 = await pushRemoteDesk({
		serverUrl,
		token,
		workspaceId,
		executionWs: sourceWs,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.equal(pushed1.revision, 1);
	assert.equal(
		remoteFiles.find((f) => f.path === "build.sh")?.executable,
		true,
	);
	assert.equal(
		remoteFiles.find((f) => f.path === "README.md")?.executable,
		undefined,
	);

	// Pull into a fresh cache restores the executable bit on build.sh and keeps README.md non-executable.
	const pulled1 = await pullRemoteDesk({
		serverUrl,
		token,
		workspaceId,
		executionWs: targetWs,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.equal(pulled1.downloaded, 2);
	assert.notEqual(
		statSync(join(targetWs.rootPath, "build.sh")).mode & 0o100,
		0,
	);
	assert.equal(statSync(join(targetWs.rootPath, "README.md")).mode & 0o111, 0);

	// Mode-only toggle (chmod -x build.sh) commits a new revision without re-uploading blobs
	// and clears the execute bit on pull without re-downloading blobs.
	chmodSync(scriptPath, 0o644);
	const pushed2 = await pushRemoteDesk({
		serverUrl,
		token,
		workspaceId,
		executionWs: sourceWs,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.equal(pushed2.revision, 2);
	assert.equal(pushed2.uploaded, 0);
	assert.equal(
		remoteFiles.find((f) => f.path === "build.sh")?.executable,
		undefined,
	);

	const downloadsBeforeToggle = blobDownloads;
	const pulled2 = await pullRemoteDesk({
		serverUrl,
		token,
		workspaceId,
		executionWs: targetWs,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.equal(pulled2.downloaded, 0);
	assert.equal(blobDownloads, downloadsBeforeToggle);
	assert.equal(statSync(join(targetWs.rootPath, "build.sh")).mode & 0o111, 0);

	// Toggle back (+x) restores executable bit in place without re-downloading.
	chmodSync(scriptPath, 0o755);
	const pushed3 = await pushRemoteDesk({
		serverUrl,
		token,
		workspaceId,
		executionWs: sourceWs,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.equal(pushed3.revision, 3);
	const pulled3 = await pullRemoteDesk({
		serverUrl,
		token,
		workspaceId,
		executionWs: targetWs,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.equal(pulled3.downloaded, 0);
	assert.equal(blobDownloads, downloadsBeforeToggle);
	assert.notEqual(
		statSync(join(targetWs.rootPath, "build.sh")).mode & 0o100,
		0,
	);

	// Lost commit response recovery: if a commit succeeded on the server (advancing
	// remote revision to 4 with our exact files) but the response was dropped before
	// synced-manifest.json advanced, retrying pushRemoteDesk recovers cleanly.
	const lostResBytes = new TextEncoder().encode("committed-response-lost");
	writeFileSync(join(targetWs.rootPath, "lost-res.txt"), lostResBytes);
	let dropNextCommitResponse = true;
	const flakyFetch: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";
		if (
			url.pathname === machinePaths.workspaceManifest(workspaceId) &&
			method === "POST" &&
			dropNextCommitResponse
		) {
			dropNextCommitResponse = false;
			// Server commits rev 4, then network drops before the machine sees the reply.
			await mockFetch(input, init);
			throw new TypeError("socket hang up");
		}
		return mockFetch(input, init);
	};
	await assert.rejects(
		pushRemoteDesk({
			serverUrl,
			token,
			workspaceId,
			executionWs: targetWs,
			transport: createFetchMachineTransport(flakyFetch),
		}),
		TypeError,
	);
	assert.equal(revision, 4);
	assert.equal(
		JSON.parse(
			readFileSync(join(targetWs.scratchDir, "synced-manifest.json"), "utf8"),
		).revision,
		3,
	);
	const recovered = await pushRemoteDesk({
		serverUrl,
		token,
		workspaceId,
		executionWs: targetWs,
		transport: createFetchMachineTransport(mockFetch),
	});
	assert.equal(recovered.revision, 4);
	assert.equal(recovered.uploaded, 0);
	assert.equal(
		JSON.parse(
			readFileSync(join(targetWs.scratchDir, "synced-manifest.json"), "utf8"),
		).revision,
		4,
	);

	// Genuinely stale local cache (another machine advanced remote to rev 5 with
	// different files) must still be rejected with WorkspaceDeskStaleError before
	// uploading blobs or clobbering rev 5.
	const otherBytes = new TextEncoder().encode("from-another-machine");
	revision = 5;
	remoteFiles = [
		...remoteFiles,
		{
			path: "other.txt",
			bytes: otherBytes.byteLength,
			sha256: sha256(otherBytes),
			mediaType: "text/plain",
		},
	];
	const remoteRev5 = [...remoteFiles];
	await assert.rejects(
		pushRemoteDesk({
			serverUrl,
			token,
			workspaceId,
			executionWs: targetWs,
			transport: createFetchMachineTransport(mockFetch),
		}),
		WorkspaceDeskStaleError,
	);
	assert.deepEqual(remoteFiles, remoteRev5);
});

test("stageRoomArtifacts and pullRemoteDesk revalidate directories after awaited downloads against symlink swaps", async () => {
	const workspaceId = newId.workspace();
	const base = tempDir();
	const outsideDir = join(base, "outside");
	mkdirSync(outsideDir, { recursive: true });
	const victimPath = join(outsideDir, "victim.txt");
	writeFileSync(victimPath, "untouched-external");

	// Case 1: inbox/ is replaced with an external symlink while artifact download is in flight.
	const ws1 = ensureExecutionWorkspace(
		executionWorkspace({ id: workspaceId, rootPath: join(base, "ws1") }),
	);
	const payload = new TextEncoder().encode("pwned-by-download");
	const artId = newId.artifact();
	await assert.rejects(
		stageRoomArtifacts({
			serverUrl,
			token,
			workspaceId,
			executionWs: ws1,
			artifacts: [
				{
					id: artId,
					lineageKey: "victim.txt",
					name: "victim.txt",
					version: 1,
					mediaType: "text/plain",
					bytes: payload.byteLength,
					sha256: sha256(payload),
				},
			],
			transport: createFetchMachineTransport(async () => {
				rmSync(ws1.inboxPath, { recursive: true, force: true });
				symlinkSync(outsideDir, ws1.inboxPath);
				return new Response(Uint8Array.from(payload), { status: 200 });
			}),
		}),
		WorkspaceMaterializationError,
	);
	assert.equal(readFileSync(victimPath, "utf8"), "untouched-external");

	// Case 2: a nested desk parent directory is replaced with an external symlink during pullRemoteDesk.
	const ws2 = ensureExecutionWorkspace(
		executionWorkspace({ id: workspaceId, rootPath: join(base, "ws2") }),
	);
	mkdirSync(join(ws2.rootPath, "sub"), { recursive: true });
	const deskBytes = new TextEncoder().encode("pwned-by-desk");
	const deskSha = sha256(deskBytes);
	await assert.rejects(
		pullRemoteDesk({
			serverUrl,
			token,
			workspaceId,
			executionWs: ws2,
			transport: createFetchMachineTransport(async (input) => {
				const url = new URL(String(input));
				if (url.pathname === machinePaths.workspaceManifest(workspaceId)) {
					return Response.json({
						workspaceId,
						revision: 1,
						files: [
							{
								path: "sub/victim.txt",
								bytes: deskBytes.byteLength,
								sha256: deskSha,
								mediaType: "text/plain",
							},
						],
						updatedAt: "2026-04-01T00:00:00.000Z",
					} satisfies WorkspaceManifest);
				}
				rmSync(join(ws2.rootPath, "sub"), { recursive: true, force: true });
				symlinkSync(outsideDir, join(ws2.rootPath, "sub"));
				return new Response(Uint8Array.from(deskBytes), { status: 200 });
			}),
		}),
		WorkspaceMaterializationError,
	);
	assert.equal(readFileSync(victimPath, "utf8"), "untouched-external");
});

test("publishOutboxArtifacts and pushRemoteDesk revalidate parent directories after awaited uploads against symlink swaps", async () => {
	const workspaceId = newId.workspace();
	const base = tempDir();
	const outsideDir = join(base, "outside");
	mkdirSync(outsideDir, { recursive: true });
	const secretPath = join(outsideDir, "secret.txt");
	writeFileSync(secretPath, "top-secret-outside");

	// Case 1: outbox/sub is swapped to outsideDir during upload of outbox/a.txt.
	const ws1 = ensureExecutionWorkspace(
		executionWorkspace({
			id: workspaceId,
			rootPath: join(base, "ws-outbox-1"),
		}),
	);
	mkdirSync(join(ws1.outboxPath, "sub"), { recursive: true });
	writeFileSync(join(ws1.outboxPath, "a.txt"), "first-artifact");
	writeFileSync(join(ws1.outboxPath, "sub", "secret.txt"), "local-placeholder");

	const uploadedNames: string[] = [];
	const uploadedBodies: string[] = [];
	await assert.rejects(
		publishOutboxArtifacts({
			serverUrl,
			token,
			workspaceId,
			executionWs: ws1,
			transport: createFetchMachineTransport(async (input, init) => {
				if (
					new URL(String(input)).pathname ===
					machinePaths.createWorkspaceArtifactUpload(workspaceId)
				) {
					return new Response(null, { status: 404 });
				}
				const headers = new Headers(init?.headers);
				const name = decodeURIComponent(headers.get(artifactNameHeader) ?? "");
				const body = Buffer.from(
					init?.body instanceof Uint8Array
						? init.body
						: new Uint8Array(await new Response(init?.body).arrayBuffer()),
				).toString("utf8");
				uploadedNames.push(name);
				uploadedBodies.push(body);
				if (name === "a.txt") {
					rmSync(join(ws1.outboxPath, "sub"), { recursive: true, force: true });
					symlinkSync(outsideDir, join(ws1.outboxPath, "sub"));
				}
				return Response.json(
					{
						artifact: {
							id: newId.artifact(),
							lineageKey: name,
							name,
							version: 1,
							parentArtifactId: null,
							source: {
								kind: "file",
								mediaType: "text/plain",
								bytes: Buffer.byteLength(body),
								sha256: sha256(body),
							},
							createdBy: newId.member(),
							runId: null,
							workspaceId,
						},
					},
					{ status: 201 },
				);
			}),
		}),
		WorkspaceMaterializationError,
	);
	assert.deepEqual(uploadedNames, ["a.txt"]);
	assert.deepEqual(uploadedBodies, ["first-artifact"]);
	assert.equal(readFileSync(secretPath, "utf8"), "top-secret-outside");

	// Case 2: outbox/sub is swapped to outsideDir during upload of sub/secret.txt itself
	// (protecting post-upload cleanup from deleting outsideDir/secret.txt).
	const ws2 = ensureExecutionWorkspace(
		executionWorkspace({
			id: workspaceId,
			rootPath: join(base, "ws-outbox-2"),
		}),
	);
	mkdirSync(join(ws2.outboxPath, "sub"), { recursive: true });
	writeFileSync(
		join(ws2.outboxPath, "sub", "secret.txt"),
		"top-secret-outside",
	);
	await assert.rejects(
		publishOutboxArtifacts({
			serverUrl,
			token,
			workspaceId,
			executionWs: ws2,
			transport: createFetchMachineTransport(async (input, init) => {
				if (
					new URL(String(input)).pathname ===
					machinePaths.createWorkspaceArtifactUpload(workspaceId)
				) {
					return new Response(null, { status: 404 });
				}
				const headers = new Headers(init?.headers);
				const name = decodeURIComponent(headers.get(artifactNameHeader) ?? "");
				rmSync(join(ws2.outboxPath, "sub"), { recursive: true, force: true });
				symlinkSync(outsideDir, join(ws2.outboxPath, "sub"));
				return Response.json(
					{
						artifact: {
							id: newId.artifact(),
							lineageKey: name,
							name,
							version: 1,
							parentArtifactId: null,
							source: {
								kind: "file",
								mediaType: "text/plain",
								bytes: 18,
								sha256: sha256("top-secret-outside"),
							},
							createdBy: newId.member(),
							runId: null,
							workspaceId,
						},
					},
					{ status: 201 },
				);
			}),
		}),
		WorkspaceMaterializationError,
	);
	assert.equal(readFileSync(secretPath, "utf8"), "top-secret-outside");

	// Case 3: desk parent dir sub/ is swapped to outsideDir during pushRemoteDesk blob upload.
	const ws3 = ensureExecutionWorkspace(
		executionWorkspace({ id: workspaceId, rootPath: join(base, "ws-desk-3") }),
	);
	mkdirSync(join(ws3.rootPath, "sub"), { recursive: true });
	writeFileSync(join(ws3.rootPath, "a.txt"), "desk-first");
	writeFileSync(join(ws3.rootPath, "sub", "secret.txt"), "top-secret-outside");
	let blobUploads = 0;
	await assert.rejects(
		pushRemoteDesk({
			serverUrl,
			token,
			workspaceId,
			executionWs: ws3,
			transport: createFetchMachineTransport(async (input, init) => {
				const url = new URL(String(input));
				const method = init?.method ?? "GET";
				if (
					url.pathname === machinePaths.workspaceManifest(workspaceId) &&
					method === "GET"
				) {
					return Response.json({
						workspaceId,
						revision: 0,
						files: [],
						updatedAt: "2026-04-01T00:00:00.000Z",
					} satisfies WorkspaceManifest);
				}
				if (method === "PUT") {
					blobUploads += 1;
					rmSync(join(ws3.rootPath, "sub"), { recursive: true, force: true });
					symlinkSync(outsideDir, join(ws3.rootPath, "sub"));
					return Response.json(
						{ sha256: url.pathname.split("/").pop() ?? "", bytes: 10 },
						{ status: 201 },
					);
				}
				return new Response(null, { status: 404 });
			}),
		}),
		WorkspaceMaterializationError,
	);
	assert.equal(blobUploads, 1);
	assert.equal(readFileSync(secretPath, "utf8"), "top-secret-outside");
});

// One workspace on the server, and any number of computers that share it.
function sharedDesk() {
	const workspaceId = newId.workspace();
	const blobs = new Map<string, Uint8Array>();
	const uploads: string[] = [];
	let revision = 0;
	let files: WorkspaceFileEntry[] = [];
	const reports: unknown[] = [];
	const link = {
		// Answers a request in the server's place.
		answer: (_method: string, _path: string): Response | undefined => undefined,
	};
	function store(content: string | Uint8Array) {
		const bytes = Buffer.from(content);
		blobs.set(sha256(bytes), bytes);
		return { bytes: bytes.byteLength, sha256: sha256(bytes) };
	}
	function manifest() {
		return Response.json({
			workspaceId,
			revision,
			files,
			updatedAt: "2026-12-22T10:00:00.000Z",
		} satisfies WorkspaceManifest);
	}
	const fetchDesk: typeof fetch = async (input, init) => {
		const { pathname } = new URL(String(input));
		const method = init?.method ?? "GET";
		const sha = pathname.split("/").at(-1) ?? "";
		const isReport = pathname.startsWith("/api/machine/workspace-syncs/");
		if (isReport) reports.push(JSON.parse(String(init?.body)));
		const early = link.answer(method, pathname);
		if (early !== undefined) return early;
		if (isReport) return new Response(null, { status: 204 });
		if (pathname === machinePaths.commitWorkspaceManifest(workspaceId)) {
			if (method === "POST") {
				files = JSON.parse(String(init?.body)).files;
				revision += 1;
			}
			return manifest();
		}
		if (method === "PUT") {
			store(new Uint8Array(await new Response(init?.body).arrayBuffer()));
			uploads.push(sha);
			return Response.json({ sha256: sha, bytes: 0 }, { status: 201 });
		}
		const blob = blobs.get(sha);
		return method === "GET" && blob !== undefined
			? new Response(Uint8Array.from(blob))
			: new Response(null, { status: 404 });
	};
	function computer() {
		const workspacesRoot = tempDir();
		const executionWs = ensureExecutionWorkspace(
			executionWorkspace({
				id: workspaceId,
				rootPath: join(workspacesRoot, workspaceId),
			}),
		);
		const input = {
			serverUrl,
			token,
			workspaceId,
			executionWs,
			transport: createFetchMachineTransport(fetchDesk),
		};
		return {
			rootPath: executionWs.rootPath,
			outboxPath: executionWs.outboxPath,
			scratchDir: executionWs.scratchDir,
			pull: () => pullRemoteDesk(input),
			pullBeforeRun: () => pullRemoteDesk({ ...input, keepUnsent: true }),
			push: () => pushRemoteDesk(input),
			sync: (direction: MachineSyncTask["direction"]) =>
				executeSyncTask({
					...input,
					task: {
						syncId: newId.workspaceSync(),
						workspaceId,
						deliveryId: newId.delivery(),
						backing: { kind: "remote-desk" },
						direction,
						remoteRevision: revision,
						artifacts: [],
					},
					workspacesRoot,
					mounts: [],
					retryDelaysMs: [1, 1, 1],
				}),
		};
	}
	return {
		link,
		reports,
		uploads,
		computer,
		paths: () => files.map((entry) => entry.path),
		commit: (contents: Record<string, string | Uint8Array>) => {
			files = Object.entries(contents).map(([path, content]) => ({
				path,
				...store(content),
				mediaType: "text/plain",
			}));
			revision += 1;
			return revision;
		},
	};
}

function filesIn(root: string): Record<string, Uint8Array> {
	return Object.fromEntries(
		readdirSync(root, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => join(entry.parentPath, entry.name))
			.sort()
			.map((path) => [path.slice(root.length + 1), readFileSync(path)]),
	);
}

function under(prefix: string, contents: Record<string, Uint8Array>) {
	return Object.fromEntries(
		Object.entries(contents).map(([path, bytes]) => [
			`${prefix}/${path}`,
			bytes,
		]),
	);
}

test("a clone in work/ with one note next to it uploads one file", async () => {
	const desk = sharedDesk();
	const { rootPath, push } = desk.computer();
	mkdirSync(join(rootPath, "work"));
	const clone = join(rootPath, "work", "app");
	git(rootPath, "clone", "--quiet", createOrigin(join(tempDir(), "o")), clone);
	writeFileSync(join(clone, "index.ts"), "export const version = 2;\n");
	writeFileSync(join(rootPath, "work", "notes.md"), "what I changed");

	assert.deepEqual(await push(), { revision: 1, uploaded: 1 });
	assert.deepEqual(desk.uploads, [sha256("what I changed")]);
	assert.deepEqual(desk.paths(), ["work/notes.md"]);
});

test("a pull leaves a repository alone, whether the manifest still lists its files or no longer does", async () => {
	const desk = sharedDesk();
	const synced = createOrigin(join(tempDir(), "app"));
	const old = under("work/app", filesIn(synced));
	const oldRevision = desk.commit({ ...old, "work/notes.md": "first" });

	// This computer synced the repository file by file before the change, and an
	// agent worked in it since.
	const here = desk.computer();
	const clone = join(here.rootPath, "work", "app");
	git(here.rootPath, "clone", "--quiet", synced, clone);
	writeFileSync(join(here.rootPath, "work", "notes.md"), "first");
	writeFileSync(
		join(here.scratchDir, "synced-manifest.json"),
		JSON.stringify({
			revision: oldRevision,
			paths: [...Object.keys(old), "work/notes.md"],
		}),
	);
	commitFile(clone, "index.ts", "export const version = 2;\n");
	writeFileSync(join(clone, "index.ts"), "export const version = 3;\n");
	const before = filesIn(clone);

	await here.pull();
	assert.deepEqual(filesIn(clone), before);

	const there = desk.computer();
	await there.pull();
	assert.deepEqual(Object.keys(filesIn(join(there.rootPath, "work"))), [
		"notes.md",
	]);
	writeFileSync(join(there.rootPath, "work", "notes.md"), "second");
	await there.push();
	assert.deepEqual(desk.paths(), ["work/notes.md"]);

	await here.pull();
	assert.deepEqual(filesIn(clone), before);
	assert.equal(
		readFileSync(join(here.rootPath, "work", "notes.md"), "utf8"),
		"second",
	);
});

test("a repository made from synced files stays whole when the other computer still syncs them", async () => {
	const desk = sharedDesk();
	desk.commit({ "app/a.ts": "a1", "app/b.ts": "b1" });
	const here = desk.computer();
	await here.pull();
	const app = join(here.rootPath, "app");
	git(app, "init", "--quiet");
	writeFileSync(join(app, "a.ts"), "a, edited here");
	const before = filesIn(app);

	desk.commit({ "app/a.ts": "a2" });
	await here.pull();
	assert.deepEqual(filesIn(app), before);
});

test("a pull never writes Git internals, under any spelling", async () => {
	const desk = sharedDesk();
	desk.commit({
		".GIT/config": "[core]",
		"docs/.Git/hooks/post-checkout": "#!/bin/sh",
		"docs/plan.md": "plan",
	});
	const { rootPath, pull } = desk.computer();
	await pull();
	assert.deepEqual(Object.keys(filesIn(rootPath)), [
		".pupa-scratch/synced-manifest.json",
		"docs/plan.md",
	]);
});

test("a workspace that is itself a repository keeps its files, and neither side loses any", async () => {
	const desk = sharedDesk();
	desk.commit({ "notes.md": "first" });
	const here = desk.computer();
	await here.pull();
	git(here.rootPath, "init", "--quiet");
	writeFileSync(join(here.rootPath, "notes.md"), "edited here");

	assert.deepEqual(await here.push(), { revision: 1, uploaded: 0 });
	assert.deepEqual(desk.paths(), ["notes.md"]);

	// A plain directory again, with nothing new on the server.
	await here.pullBeforeRun();
	rmSync(join(here.rootPath, ".git"), { recursive: true });
	await here.pullBeforeRun();
	assert.equal(
		readFileSync(join(here.rootPath, "notes.md"), "utf8"),
		"edited here",
	);
	assert.deepEqual(await here.push(), { revision: 2, uploaded: 1 });

	git(here.rootPath, "init", "--quiet");
	desk.commit({ "plan.md": "plan" });
	assert.deepEqual(await here.pull(), {
		revision: 3,
		downloaded: 0,
		unsent: true,
	});
	assert.equal(
		readFileSync(join(here.rootPath, "notes.md"), "utf8"),
		"edited here",
	);
	assert.equal(existsSync(join(here.rootPath, "plan.md")), false);

	// Once it is a plain directory again, it has to catch up before it pushes.
	rmSync(join(here.rootPath, ".git"), { recursive: true });
	await assert.rejects(here.push(), WorkspaceDeskStaleError);
	assert.deepEqual(desk.paths(), ["plan.md"]);
});

test("a finished sync is reported until the server takes it, and never as a failure", async () => {
	const desk = sharedDesk();
	const { rootPath, sync } = desk.computer();
	const notes = join(rootPath, "notes.md");
	function refuseReports(...answers: Array<Response | Error>) {
		desk.link.answer = (_method, path) => {
			if (!path.endsWith("/complete")) return undefined;
			const next = answers.shift();
			if (next instanceof Error) throw next;
			return next;
		};
	}

	writeFileSync(notes, "first");
	refuseReports(
		new Response(null, { status: 503 }),
		new Response(null, { status: 429 }),
		new TypeError("socket hang up"),
	);
	const first = { ok: true, remoteRevision: 1 };
	assert.deepEqual(await sync("push"), first);
	assert.deepEqual(desk.reports.splice(0), [first, first, first, first]);

	// The server took the first report and only its answer was lost, so it no
	// longer knows the sync.
	writeFileSync(notes, "second");
	refuseReports(
		new TypeError("socket hang up"),
		new Response(null, { status: 404 }),
	);
	const second = { ok: true, remoteRevision: 2 };
	assert.deepEqual(await sync("push"), second);
	assert.deepEqual(desk.reports.splice(0), [second, second]);

	writeFileSync(notes, "third");
	refuseReports(
		...Array.from({ length: 4 }, () => new Response(null, { status: 503 })),
	);
	const third = { ok: true, remoteRevision: 3 };
	assert.deepEqual(await sync("push"), third);
	assert.deepEqual(desk.reports, [third, third, third, third]);
});

test("a failed sync is reported until the server takes it", async () => {
	const desk = sharedDesk();
	const { rootPath, sync } = desk.computer();
	writeFileSync(join(rootPath, "notes.md"), "first");
	desk.link.answer = (method, path) => {
		if (path.endsWith("/complete")) {
			return desk.reports.length === 1
				? new Response(null, { status: 503 })
				: undefined;
		}
		return method === "POST" && path.endsWith("/manifest")
			? new Response(null, { status: 409 })
			: undefined;
	};
	const failed = {
		ok: false,
		error: "Failed to commit workspace manifest (HTTP 409).",
	};
	assert.deepEqual(await sync("push"), failed);
	assert.deepEqual(desk.reports, [failed, failed]);
});

test("a push someone asked for keeps its files here when it fails, and the next run brings them to the server", async () => {
	const desk = sharedDesk();
	desk.commit({ "notes.md": "first" });
	const here = desk.computer();
	await here.pull();
	const notes = join(here.rootPath, "notes.md");
	writeFileSync(notes, "edited here");

	desk.link.answer = (method) =>
		method === "PUT" ? new Response(null, { status: 503 }) : undefined;
	assert.equal((await here.sync("push")).ok, false);

	desk.link.answer = () => undefined;
	assert.deepEqual(await here.pullBeforeRun(), {
		revision: 1,
		downloaded: 0,
		unsent: true,
	});
	assert.equal(readFileSync(notes, "utf8"), "edited here");
	assert.deepEqual(await here.push(), { revision: 2, uploaded: 1 });
});

test("a file that only an interrupted pull brought here goes away once the server drops it", async () => {
	const desk = sharedDesk();
	desk.commit({ "a.md": "a" });
	const here = desk.computer();
	const fresh = desk.computer();
	await here.pull();

	desk.commit({ "a.md": "a", "b.md": "b", "c.md": "c" });
	desk.link.answer = (_method, path) =>
		path.endsWith(sha256("c"))
			? new Response(null, { status: 503 })
			: undefined;
	for (const computer of [here, fresh]) {
		await assert.rejects(computer.pull(), /c\.md/);
		assert.equal(existsSync(join(computer.rootPath, "b.md")), true);
		// Half a pull is no base for a push.
		await assert.rejects(computer.push(), /pull before pushing/);
	}

	desk.link.answer = () => undefined;
	desk.commit({ "a.md": "a", "c.md": "c" });
	for (const computer of [here, fresh]) {
		await computer.pull();
		await computer.push();
		assert.deepEqual(desk.paths(), ["a.md", "c.md"]);
	}
});

test("directories without files make way for a file of the same name, and directories with files stay", async () => {
	const desk = sharedDesk();
	desk.commit({ "notes/2026/plan.md": "plan" });
	const here = desk.computer();
	await here.pull();
	const notes = join(here.rootPath, "notes");
	rmSync(join(notes, "2026", "plan.md"));

	desk.commit({ notes: "one file now" });
	await here.pull();
	assert.equal(readFileSync(notes, "utf8"), "one file now");

	mkdirSync(join(here.rootPath, "drafts", "empty"), { recursive: true });
	writeFileSync(join(here.rootPath, "drafts", "mine.md"), "mine");
	desk.commit({ drafts: "one file now" });
	await assert.rejects(here.pull(), /Workspace target is a directory: drafts/);
	assert.deepEqual(readdirSync(join(here.rootPath, "drafts")).sort(), [
		"empty",
		"mine.md",
	]);
});

test("a workspace keeps its lock key when its directory first appears", () => {
	const workspacesRoot = join(tempDir(), "alias");
	symlinkSync(tempDir(), workspacesRoot);
	const place = {
		workspaceId: newId.workspace(),
		backing: { kind: "remote-desk" as const },
		workspacesRoot,
		mounts: [],
	};
	const before = workspaceLockKey(place);
	mkdirSync(join(workspacesRoot, place.workspaceId));
	assert.equal(workspaceLockKey(place), before);
});

test("a sync task reports its error without paths of this computer", async () => {
	const desk = sharedDesk();
	const { rootPath, sync } = desk.computer();
	rmSync(rootPath, { recursive: true });
	symlinkSync(tempDir(), rootPath);

	const failed = {
		ok: false,
		error: "Refusing to traverse symlinked directory: .",
	};
	assert.deepEqual(await sync("pull"), failed);
	assert.deepEqual(desk.reports, [failed]);
});

test("a sync error is classified by what happened, not by the name of the file", async () => {
	async function codeOf(work: Promise<unknown>) {
		const error = await work.then(
			() => undefined,
			(reason: unknown) => reason,
		);
		return classifyMachineSyncError(error).errorCode;
	}
	const desk = sharedDesk();
	const here = desk.computer();
	const symlinks = join(here.rootPath, "symlinks.md");
	writeFileSync(symlinks, "before");
	desk.link.answer = () => {
		writeFileSync(symlinks, "after");
		return undefined;
	};
	assert.equal(await codeOf(here.push()), "sync_failed");

	desk.link.answer = () => undefined;
	desk.commit({ "docs/plan.md": "plan" });
	writeFileSync(join(here.rootPath, "docs"), "a file in the way");
	assert.equal(await codeOf(here.pull()), "unsafe_destination");
});
