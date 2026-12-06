import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { newId } from "../../../../packages/contract/src/ids.ts";
import {
	JobArtifactList,
	MachinePullResponse,
	machineIdempotencyKeyHeader,
	machinePaths,
	machineRunEpochHeader,
	PublishedWorkspaceArtifact,
	UploadedWorkspaceBlob,
} from "../../../../packages/contract/src/machine-api.ts";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import {
	emptyRoom,
	reduceRoom,
} from "../../../../packages/contract/src/room.ts";
import {
	contractHeader,
	contractVersion,
} from "../../../../packages/contract/src/version.ts";
import {
	AcceptedArtifactResponse,
	AddAgentResponse,
	MachineList,
	paths,
	UploadedArtifact,
	WorkspacePolicyResponse,
	WorkspaceSyncResponse,
} from "../../../../packages/contract/src/web-api.ts";
import {
	artifactNameHeader,
	artifactRunHeader,
	artifactSummaryHeader,
	MountName,
	Sha256,
	WorkspaceManifest,
} from "../../../../packages/contract/src/workspaces.ts";
import {
	executionWorkspace,
	WorkspaceScanLimitError,
} from "../../../runtime/workspace.ts";
import { createLocalEventStream } from "../../event-stream.ts";
import { defaultOrgId } from "../../store.ts";
import { openSqliteStore } from "../../store-sqlite.ts";
import { createTestDatabase } from "../../test-postgres.ts";
import {
	addAgent,
	createDelivery,
	createMachine,
	eventually,
	expectError,
	finishedRuns,
	json,
	quietLog,
	readEvents,
	say,
	setUpAdmin,
	startPupa,
	tempDir,
} from "../../testing.ts";
import {
	createDirectoryObjectStore,
	type ObjectStore,
} from "../images/object-store.ts";
import { openRooms } from "../rooms/rooms.ts";
import { createDurableRunCoordinator } from "../runs/durable-runs.ts";
import {
	publishOutboxAndPushServerWorkspace,
	publishRoomArtifact,
	pullServerWorkspace,
	serverWorkspaceRoot,
	WorkspaceBlobUnavailableError,
	WorkspaceFileChangedError,
	WorkspaceManifestConflictError,
	WorkspaceNotInitializedError,
	WorkspaceSyncAbortedError,
	WorkspaceUnsafeDestinationError,
} from "./server-workspace.ts";

const sha256Of = (bytes: Uint8Array): Sha256 =>
	Sha256.parse(createHash("sha256").update(bytes).digest("hex"));

test("web artifact upload, versioning, download, and acceptance flow", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, {
		title: "Quarterly Deck",
	});

	const v1Bytes = Buffer.from("slide-deck-v1", "utf8");
	const upload1 = await pupa.app.request(paths.uploadArtifact(delivery.id), {
		method: "POST",
		headers: {
			cookie: ana.client.cookie ?? "",
			[contractHeader]: contractVersion.web,
			"content-type": "application/pdf",
			[artifactNameHeader]: encodeURIComponent("decks/q4-review.pdf"),
			[artifactSummaryHeader]: encodeURIComponent("First draft"),
		},
		body: v1Bytes,
	});
	assert.equal(upload1.status, 201);
	const { artifact: a1 } = UploadedArtifact.parse(await json(upload1));
	assert.equal(a1.name, "decks/q4-review.pdf");
	assert.equal(a1.version, 1);
	assert.equal(a1.parentArtifactId, null);
	assert.equal(a1.source.bytes, v1Bytes.byteLength);
	assert.equal(a1.source.sha256, sha256Of(v1Bytes));
	assert.equal(a1.summary, "First draft");

	const v2Bytes = Buffer.from("slide-deck-v2-final", "utf8");
	const upload2 = await pupa.app.request(paths.uploadArtifact(delivery.id), {
		method: "POST",
		headers: {
			cookie: ana.client.cookie ?? "",
			[contractHeader]: contractVersion.web,
			"content-type": "application/pdf",
			[artifactNameHeader]: encodeURIComponent("decks/q4-review.pdf"),
		},
		body: v2Bytes,
	});
	assert.equal(upload2.status, 201);
	const { artifact: a2 } = UploadedArtifact.parse(await json(upload2));
	assert.equal(a2.version, 2);
	assert.equal(a2.parentArtifactId, a1.id);

	const download = await ana.client.get(
		paths.downloadArtifact(delivery.id, a2.id),
	);
	assert.equal(download.status, 200);
	assert.equal(download.headers.get("content-type"), "application/pdf");
	assert.equal(download.headers.get("x-content-type-options"), "nosniff");
	assert.equal(download.headers.get("cache-control"), "private");
	assert.match(
		download.headers.get("content-disposition") ?? "",
		/attachment; filename="q4-review\.pdf"/,
	);
	assert.deepEqual(Buffer.from(await download.arrayBuffer()), v2Bytes);

	const acceptRes = await ana.client.post(
		paths.acceptArtifact(delivery.id, a2.id),
		{ note: "Approved for board meeting" },
	);
	assert.equal(acceptRes.status, 200);
	assert.deepEqual(AcceptedArtifactResponse.parse(await json(acceptRes)), {
		artifactId: a2.id,
		lineageKey: "decks/q4-review.pdf",
		strategy: "manual",
	});

	const events = await readEvents(ana.client, delivery.id, (list) =>
		list.some((event) => event.kind === "artifact.accepted"),
	);
	const state = events.reduce(reduceRoom, emptyRoom);
	assert.equal(state.artifacts.size, 2);
	assert.equal(state.acceptedArtifacts.get(a2.lineageKey)?.artifactId, a2.id);
	assert.equal(
		state.acceptedArtifacts.get(a2.lineageKey)?.note,
		"Approved for board meeting",
	);
});

test("server-hosted agent pulls inbox artifacts, publishes outbox, pushes remote desk, and honors manual sync + pupa-sync directive", async (t) => {
	let turn = 0;
	let sawInboxText = "";
	let sawDraftInTurn2 = "";
	const pupa = await startPupa({
		runner: async ({ workspace, prompt }) => {
			turn += 1;
			if (turn === 1) {
				assert.match(prompt, /brief\.md \(v1,/);
				sawInboxText = readFileSync(
					join(workspace.inboxPath, "brief.md"),
					"utf8",
				);
				writeFileSync(join(workspace.rootPath, "notes.txt"), "private draft");
				mkdirSync(join(workspace.outboxPath, "final"), { recursive: true });
				writeFileSync(
					join(workspace.outboxPath, "final", "summary.txt"),
					"summary v1",
				);
				return { reply: "Drafted summary." };
			}
			sawDraftInTurn2 = readFileSync(
				join(workspace.rootPath, "notes.txt"),
				"utf8",
			);
			assert.equal(
				existsSync(join(workspace.outboxPath, "final", "summary.txt")),
				false,
				"previously published outbox file was cleared",
			);
			mkdirSync(join(workspace.outboxPath, "final"), { recursive: true });
			writeFileSync(
				join(workspace.outboxPath, "final", "summary.txt"),
				"summary v2 via directive",
			);
			return {
				reply: [
					"Published updated summary.",
					"",
					"```pupa-sync",
					'{"publishOutbox": true, "pushDesk": false}',
					"```",
				].join("\n"),
			};
		},
	});
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, { title: "Editorial" });
	await addAgent(ana.client, delivery.id, "writer");

	const uploadBrief = await pupa.app.request(
		paths.uploadArtifact(delivery.id),
		{
			method: "POST",
			headers: {
				cookie: ana.client.cookie ?? "",
				[contractHeader]: contractVersion.web,
				"content-type": "text/markdown",
				[artifactNameHeader]: encodeURIComponent("brief.md"),
			},
			body: Buffer.from("# Launch brief\n", "utf8"),
		},
	);
	assert.equal(uploadBrief.status, 201);

	await say(ana.client, delivery.id, "@writer draft the summary");
	const afterTurn1 = await readEvents(ana.client, delivery.id, finishedRuns(1));
	assert.equal(sawInboxText, "# Launch brief\n");

	const state1 = afterTurn1.reduce(reduceRoom, emptyRoom);
	const publishedV1 = [...state1.artifacts.values()].find(
		(a) => a.name === "final/summary.txt",
	);
	assert.ok(publishedV1);
	assert.equal(publishedV1.version, 1);

	const ws = [...state1.workspaces.values()][0];
	assert.ok(ws);
	assert.equal(ws.remoteRevision, 1);

	// Switch workspace to manual syncMode
	const policyRes = await ana.client.post(
		paths.updateWorkspacePolicy(delivery.id, ws.id),
		{ syncMode: "manual" },
	);
	assert.equal(policyRes.status, 200);
	assert.deepEqual(WorkspacePolicyResponse.parse(await json(policyRes)), {
		workspaceId: ws.id,
		syncMode: "manual",
	});

	// Turn 2: manual mode, agent uses pupa-sync directive to publish outbox only
	await say(ana.client, delivery.id, "@writer publish v2");
	const afterTurn2 = await readEvents(ana.client, delivery.id, finishedRuns(2));
	assert.equal(sawDraftInTurn2, "private draft");

	const state2 = afterTurn2.reduce(reduceRoom, emptyRoom);
	const publishedV2 = [...state2.artifacts.values()].find(
		(a) => a.name === "final/summary.txt" && a.version === 2,
	);
	assert.ok(publishedV2);
	const messages = afterTurn2.flatMap((e) =>
		e.kind === "message.posted" ? [e.message.body] : [],
	);
	assert.ok(messages.includes("Published updated summary."));
	assert.equal(
		messages.some((m) => m.includes("pupa-sync")),
		false,
		"pupa-sync fence must be stripped from visible room messages",
	);

	// Explicit server sync completes synchronously with HTTP 200
	const syncRes = await ana.client.post(
		paths.syncWorkspace(delivery.id, ws.id),
		{ direction: "both" },
	);
	assert.equal(syncRes.status, 200);
	const synced = WorkspaceSyncResponse.parse(await json(syncRes));
	assert.equal(synced.status, "completed");
	assert.equal(synced.remoteRevision, 2);
});

test("machine mounts, workspace policy, blob/manifest CAS, machine artifacts, and pull syncTasks round-trip", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, {
		title: "Media Production",
	});
	const created = await createMachine(ana.client, "studio-mac");
	const connectionId = newId.machineConnection();
	const mountName = MountName.parse("footage");

	const machineHeaders = (extra: Record<string, string> = {}) => ({
		[contractHeader]: contractVersion.machine,
		authorization: `Bearer ${created.token}`,
		...extra,
	});

	// Heartbeat with programs + mounts
	const hbRes = await pupa.app.request(machinePaths.heartbeat, {
		method: "POST",
		headers: machineHeaders({ "content-type": "application/json" }),
		body: JSON.stringify({
			connectionId,
			register: true,
			contractVersion: contractVersion.machine,
			programs: readyReport(),
			mounts: [{ name: mountName, label: "Raw Footage" }],
			runs: [],
		}),
	});
	assert.equal(hbRes.status, 200);

	// GET /api/machines exposes declared mounts
	const listed = MachineList.parse(
		await json(await ana.client.get(paths.machines)),
	);
	assert.deepEqual(listed.machines[0]?.mounts, [
		{ name: mountName, label: "Raw Footage" },
	]);

	// Server agent cannot use host-mount
	await expectError(
		await ana.client.post(paths.agents(delivery.id), {
			handle: "srv-mount",
			displayName: "Bad Server",
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
			workspace: {
				backing: { kind: "host-mount", mountName },
				syncMode: "auto",
			},
		}),
		400,
		"invalid_request",
	);

	// Machine agent with undeclared mount is rejected with mount_unavailable
	await expectError(
		await ana.client.post(paths.agents(delivery.id), {
			handle: "mch-missing",
			displayName: "Bad Mount",
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: {
				kind: "machine",
				machineId: created.machine.id,
				acceptsRoomCommands: true,
			},
			workspace: {
				backing: { kind: "host-mount", mountName: MountName.parse("missing") },
				syncMode: "auto",
			},
		}),
		409,
		"mount_unavailable",
	);

	// Machine agent with declared mount succeeds
	const addRes = await ana.client.post(paths.agents(delivery.id), {
		handle: "editor",
		displayName: "Video Editor",
		runner: "claude-code",
		model: "claude-haiku-5-5",
		host: {
			kind: "machine",
			machineId: created.machine.id,
			acceptsRoomCommands: true,
		},
		workspace: {
			backing: { kind: "host-mount", mountName },
			syncMode: "manual",
		},
	});
	assert.equal(addRes.status, 201);
	const { memberId } = AddAgentResponse.parse(await json(addRes));

	const initialEvents = await readEvents(ana.client, delivery.id, (list) =>
		list.some((e) => e.kind === "member.joined" && e.member.id === memberId),
	);
	const joinedMember = initialEvents.find(
		(e) => e.kind === "member.joined" && e.member.id === memberId,
	);
	assert.ok(
		joinedMember?.kind === "member.joined" &&
			joinedMember.member.kind === "agent" &&
			joinedMember.member.agent.workspace !== undefined,
	);
	const workspaceId = joinedMember.member.agent.workspace.id;

	// Upload blob: SHA mismatch rejected with 400
	const blobBytes = Buffer.from("project-timeline-xml", "utf8");
	const blobSha = sha256Of(blobBytes);
	const wrongSha = Sha256.parse("0".repeat(64));
	await expectError(
		await pupa.app.request(
			machinePaths.uploadWorkspaceBlob(workspaceId, wrongSha),
			{
				method: "PUT",
				headers: machineHeaders({ "content-type": "application/octet-stream" }),
				body: blobBytes,
			},
		),
		400,
		"invalid_request",
	);

	// Upload blob with matching SHA succeeds and downloads identically
	const uploadBlob = await pupa.app.request(
		machinePaths.uploadWorkspaceBlob(workspaceId, blobSha),
		{
			method: "PUT",
			headers: machineHeaders({ "content-type": "application/octet-stream" }),
			body: blobBytes,
		},
	);
	assert.equal(uploadBlob.status, 200);
	assert.deepEqual(UploadedWorkspaceBlob.parse(await json(uploadBlob)), {
		sha256: blobSha,
		bytes: blobBytes.byteLength,
	});

	const downloadBlob = await pupa.app.request(
		machinePaths.downloadWorkspaceBlob(workspaceId, blobSha),
		{ headers: machineHeaders() },
	);
	assert.equal(downloadBlob.status, 200);
	assert.deepEqual(Buffer.from(await downloadBlob.arrayBuffer()), blobBytes);

	// Manifest GET -> commit CAS conflict (409) -> commit success (200)
	const getManifest = await pupa.app.request(
		machinePaths.workspaceManifest(workspaceId),
		{ headers: machineHeaders() },
	);
	assert.equal(getManifest.status, 200);
	const manifest0 = WorkspaceManifest.parse(await json(getManifest));
	assert.equal(manifest0.revision, 0);
	assert.deepEqual(manifest0.files, []);

	const files = [
		{
			path: "cut.xml",
			bytes: blobBytes.byteLength,
			sha256: blobSha,
			mediaType: "application/xml",
		},
	];
	const badCommit = await pupa.app.request(
		machinePaths.commitWorkspaceManifest(workspaceId),
		{
			method: "POST",
			headers: machineHeaders({ "content-type": "application/json" }),
			body: JSON.stringify({ expectedRevision: 5, files }),
		},
	);
	assert.equal(badCommit.status, 409);

	const goodCommit = await pupa.app.request(
		machinePaths.commitWorkspaceManifest(workspaceId),
		{
			method: "POST",
			headers: machineHeaders({ "content-type": "application/json" }),
			body: JSON.stringify({ expectedRevision: 0, files }),
		},
	);
	assert.equal(goodCommit.status, 200);
	const manifest1 = WorkspaceManifest.parse(await json(goodCommit));
	assert.equal(manifest1.revision, 1);
	assert.deepEqual(manifest1.files, files);

	// Machine artifact publish with a non-existent runId must be fenced (409),
	// while standalone manual sync publication (no runId) succeeds.
	const clipBytes = Buffer.from("rendered-audio-track", "utf8");
	const fakeRunId = newId.run();
	const fencedArtifact = await pupa.app.request(
		machinePaths.publishWorkspaceArtifact(workspaceId),
		{
			method: "POST",
			headers: machineHeaders({
				"content-type": "audio/mpeg",
				[artifactNameHeader]: encodeURIComponent("audio/mix.mp3"),
				[artifactRunHeader]: fakeRunId,
			}),
			body: clipBytes,
		},
	);
	assert.equal(fencedArtifact.status, 409);

	const pubArtifact = await pupa.app.request(
		machinePaths.publishWorkspaceArtifact(workspaceId),
		{
			method: "POST",
			headers: machineHeaders({
				"content-type": "audio/mpeg",
				[artifactNameHeader]: encodeURIComponent("audio/mix.mp3"),
			}),
			body: clipBytes,
		},
	);
	assert.equal(pubArtifact.status, 201);
	const { artifact: published } = PublishedWorkspaceArtifact.parse(
		await json(pubArtifact),
	);
	assert.equal(published.name, "audio/mix.mp3");
	assert.equal(published.runId, null);
	assert.equal(published.workspaceId, workspaceId);

	const listedArtifacts = await pupa.app.request(
		machinePaths.workspaceArtifacts(workspaceId),
		{ headers: machineHeaders() },
	);
	assert.equal(listedArtifacts.status, 200);
	assert.equal(
		JobArtifactList.parse(await json(listedArtifacts)).artifacts.length,
		1,
	);

	const dlArtifact = await pupa.app.request(
		machinePaths.downloadWorkspaceArtifact(workspaceId, published.id),
		{ headers: machineHeaders() },
	);
	assert.equal(dlArtifact.status, 200);
	assert.deepEqual(Buffer.from(await dlArtifact.arrayBuffer()), clipBytes);

	// Queue machine workspace sync -> pull receives syncTasks even when freeSlots === 0 -> complete sync
	const queueSync = await ana.client.post(
		paths.syncWorkspace(delivery.id, workspaceId),
		{ direction: "both" },
	);
	assert.equal(queueSync.status, 202);
	const queued = WorkspaceSyncResponse.parse(await json(queueSync));
	assert.equal(queued.status, "queued");

	const pullRes = await pupa.app.request(machinePaths.pull, {
		method: "POST",
		headers: machineHeaders({ "content-type": "application/json" }),
		body: JSON.stringify({ connectionId, freeSlots: 0, waitMs: 5_000 }),
	});
	assert.equal(pullRes.status, 200);
	const pulled = MachinePullResponse.parse(await json(pullRes));
	assert.equal(pulled.syncTasks.length, 1);
	assert.equal(pulled.syncTasks[0]?.syncId, queued.syncId);
	assert.equal(pulled.syncTasks[0]?.workspaceId, workspaceId);
	assert.equal(pulled.syncTasks[0]?.direction, "both");
	assert.equal(pulled.syncTasks[0]?.remoteRevision, 1);
	assert.equal(pulled.syncTasks[0]?.artifacts.length, 1);

	const completeRes = await pupa.app.request(
		machinePaths.completeWorkspaceSync(queued.syncId),
		{
			method: "POST",
			headers: machineHeaders({ "content-type": "application/json" }),
			body: JSON.stringify({ ok: true, remoteRevision: 1 }),
		},
	);
	assert.equal(completeRes.status, 204);

	const finalEvents = await readEvents(ana.client, delivery.id, (list) =>
		list.some(
			(e) =>
				e.kind === "workspace.updated" &&
				e.workspaceId === workspaceId &&
				e.lastSyncedAt !== null &&
				e.lastSyncedAt !== undefined,
		),
	);
	const finalState = finalEvents.reduce(reduceRoom, emptyRoom);
	assert.ok(finalState.workspaces.get(workspaceId)?.lastSyncedAt !== null);
});

test("server workspace pull rejects symlinked ancestor directories planted by an agent", async (t) => {
	const dataDir = tempDir();
	const outsideDir = tempDir();
	let turn = 0;
	const pupa = await startPupa({
		dataDir,
		runner: async (request) => {
			turn += 1;
			if (turn === 1) {
				mkdirSync(join(request.workspace.rootPath, "nested"), {
					recursive: true,
				});
				writeFileSync(
					join(request.workspace.rootPath, "nested", "note.txt"),
					"original-content",
				);
				return { reply: "Seeded nested/note.txt" };
			}
			// Replace synced directory with a symlink pointing outside the workspace
			// and keep the old remote manifest intact via pushDesk: false.
			rmSync(join(request.workspace.rootPath, "nested"), {
				recursive: true,
				force: true,
			});
			symlinkSync(outsideDir, join(request.workspace.rootPath, "nested"));
			return {
				reply: 'Planted symlink.\n```pupa-sync\n{"pushDesk": false}\n```',
			};
		},
	});
	t.after(() => pupa.close());

	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, {
		title: "Symlink ancestor guard",
	});
	const agentId = await addAgent(ana.client, delivery.id, "claude", {
		kind: "server",
	});

	await say(ana.client, delivery.id, "@claude seed nested");
	await readEvents(ana.client, delivery.id, finishedRuns(1));

	await say(ana.client, delivery.id, "@claude plant symlink");
	await readEvents(ana.client, delivery.id, finishedRuns(2));

	const events = await readEvents(ana.client, delivery.id, (list) =>
		list.some((e) => e.kind === "member.joined" && e.member.id === agentId),
	);
	const workspaceId = events
		.reduce(reduceRoom, emptyRoom)
		.workspaces.values()
		.next().value?.id;
	assert.ok(workspaceId);

	const syncRes = await ana.client.post(
		paths.syncWorkspace(delivery.id, workspaceId),
		{ direction: "pull" },
	);
	assert.equal(syncRes.status, 409);
	assert.equal(
		existsSync(join(outsideDir, "note.txt")),
		false,
		"pull must never follow a symlinked ancestor outside the workspace",
	);
});

test("automatic server pre-run pull preserves untracked drafts created with pushDesk: false", async (t) => {
	const dataDir = tempDir();
	let turn = 0;
	let sawDraftOnTurn2: string | null = null;
	const pupa = await startPupa({
		dataDir,
		runner: async (request) => {
			turn += 1;
			if (turn === 1) {
				writeFileSync(
					join(request.workspace.rootPath, "draft-only.txt"),
					"unpushed-local-draft",
				);
				return {
					reply: 'Kept draft local.\n```pupa-sync\n{"pushDesk": false}\n```',
				};
			}
			const draftPath = join(request.workspace.rootPath, "draft-only.txt");
			sawDraftOnTurn2 = existsSync(draftPath)
				? readFileSync(draftPath, "utf8")
				: null;
			return { reply: "Checked draft." };
		},
	});
	t.after(() => pupa.close());

	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, {
		title: "Preserve server drafts",
	});
	await addAgent(ana.client, delivery.id, "claude", { kind: "server" });

	await say(ana.client, delivery.id, "@claude write draft without push");
	await readEvents(ana.client, delivery.id, finishedRuns(1));

	await say(ana.client, delivery.id, "@claude check draft after auto pull");
	await readEvents(ana.client, delivery.id, finishedRuns(2));

	assert.equal(sawDraftOnTurn2, "unpushed-local-draft");
});

test("split control/worker deployment dispatches server workspace syncs to the worker instead of wiping remote desk from control node", async (t) => {
	const databaseUrl = await createTestDatabase();
	const controlDir = tempDir();
	const workerDir = tempDir();

	const control = await startPupa({
		databaseUrl,
		dataDir: controlDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "control",
		},
	});
	const worker = await startPupa({
		databaseUrl,
		dataDir: workerDir,
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: undefined,
			role: "worker",
		},
		runner: async (request) => {
			writeFileSync(
				join(request.workspace.rootPath, "worker-file.txt"),
				"from-worker-node",
			);
			mkdirSync(request.workspace.outboxPath, { recursive: true });
			writeFileSync(
				join(request.workspace.outboxPath, "deliverable.txt"),
				"from-worker-outbox",
			);
			return {
				reply:
					'Saved on worker.\n```pupa-sync\n{"publishOutbox": false, "pushDesk": false}\n```',
			};
		},
	});
	t.after(async () => {
		await worker.close();
		await control.close();
	});

	const ana = await setUpAdmin(control.app);
	const delivery = await createDelivery(ana.client, {
		title: "Split control worker sync",
	});
	await addAgent(ana.client, delivery.id, "claude", { kind: "server" });

	await say(ana.client, delivery.id, "@claude write files on worker");
	const afterRun = await readEvents(ana.client, delivery.id, finishedRuns(1));
	const ws = [...afterRun.reduce(reduceRoom, emptyRoom).workspaces.values()][0];
	assert.ok(ws);
	assert.equal(ws.remoteRevision, 0);

	// Control node does NOT hold the worker's files; sync must queue (202) and execute on worker.
	const syncRes = await ana.client.post(
		paths.syncWorkspace(delivery.id, ws.id),
		{ direction: "push" },
	);
	assert.equal(syncRes.status, 202);
	const syncBody = WorkspaceSyncResponse.parse(await json(syncRes));
	assert.equal(syncBody.status, "queued");

	// Worker executes the queued server sync, publishes outbox/deliverable.txt, and advances remoteRevision to 1.
	const afterSync = await readEvents(
		ana.client,
		delivery.id,
		(list) =>
			list.some(
				(e) =>
					e.kind === "artifact.published" &&
					e.artifact.name === "deliverable.txt",
			) &&
			list.some(
				(e) =>
					e.kind === "workspace.updated" &&
					e.workspaceId === ws.id &&
					e.remoteRevision === 1,
			),
	);
	const finalState = afterSync.reduce(reduceRoom, emptyRoom);
	assert.equal(finalState.workspaces.get(ws.id)?.remoteRevision, 1);
	assert.equal(
		existsSync(join(controlDir, "workspaces", ws.id)),
		false,
		"control node must never materialize an empty local workspace dir",
	);
});

test("interrupted machine workspace syncs are recovered on reconnect and after stale lease", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());

	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, {
		title: "Sync task recovery",
	});
	const created = await createMachine(ana.client, "Recoverable Laptop");
	const machineHeaders = (extra: Record<string, string> = {}) => ({
		authorization: `Bearer ${created.token}`,
		[contractHeader]: String(contractVersion.machine),
		...extra,
	});
	const conn1 = newId.machineConnection();
	assert.equal(
		(
			await pupa.app.request(machinePaths.heartbeat, {
				method: "POST",
				headers: machineHeaders({ "content-type": "application/json" }),
				body: JSON.stringify({
					connectionId: conn1,
					register: true,
					contractVersion: String(contractVersion.machine),
					programs: readyReport(),
					runs: [],
				}),
			})
		).status,
		200,
	);

	const addRes = await ana.client.post(paths.agents(delivery.id), {
		handle: "sync-bot",
		displayName: "Sync Bot",
		runner: "claude-code",
		model: "claude-sonnet-5-5",
		host: {
			kind: "machine",
			machineId: created.machine.id,
			acceptsRoomCommands: true,
		},
		workspace: { backing: { kind: "remote-desk" }, syncMode: "manual" },
	});
	assert.equal(addRes.status, 201);
	const { memberId } = AddAgentResponse.parse(await json(addRes));
	const roomEvents = await readEvents(ana.client, delivery.id, (list) =>
		list.some((e) => e.kind === "member.joined" && e.member.id === memberId),
	);
	const workspaceId = [
		...roomEvents.reduce(reduceRoom, emptyRoom).workspaces.values(),
	].find((ws) => ws.memberId === memberId)?.id;
	assert.ok(workspaceId);

	const queuedRes = await ana.client.post(
		paths.syncWorkspace(delivery.id, workspaceId),
		{ direction: "push" },
	);
	assert.equal(queuedRes.status, 202);
	const queued = WorkspaceSyncResponse.parse(await json(queuedRes));

	// Machine claims the sync task on conn1, then crashes before completing it.
	const firstPull = MachinePullResponse.parse(
		await json(
			await pupa.app.request(machinePaths.pull, {
				method: "POST",
				headers: machineHeaders({ "content-type": "application/json" }),
				body: JSON.stringify({
					connectionId: conn1,
					freeSlots: 0,
					waitMs: 0,
				}),
			}),
		),
	);
	assert.equal(firstPull.syncTasks.length, 1);
	assert.equal(firstPull.syncTasks[0]?.syncId, queued.syncId);

	// Reconnecting with a fresh connectionId (register: true) requeues interrupted syncs.
	const conn2 = newId.machineConnection();
	assert.equal(
		(
			await pupa.app.request(machinePaths.heartbeat, {
				method: "POST",
				headers: machineHeaders({ "content-type": "application/json" }),
				body: JSON.stringify({
					connectionId: conn2,
					register: true,
					contractVersion: String(contractVersion.machine),
					programs: readyReport(),
					runs: [],
				}),
			})
		).status,
		200,
	);

	const recoveredPull = MachinePullResponse.parse(
		await json(
			await pupa.app.request(machinePaths.pull, {
				method: "POST",
				headers: machineHeaders({ "content-type": "application/json" }),
				body: JSON.stringify({
					connectionId: conn2,
					freeSlots: 0,
					waitMs: 0,
				}),
			}),
		),
	);
	assert.equal(recoveredPull.syncTasks.length, 1);
	assert.equal(recoveredPull.syncTasks[0]?.syncId, queued.syncId);

	// Explicit ?ids= query resolves older non-latest artifact versions directly.
	const uploadV1 = await pupa.app.request(paths.uploadArtifact(delivery.id), {
		method: "POST",
		headers: {
			cookie: ana.client.cookie ?? "",
			[contractHeader]: contractVersion.web,
			"content-type": "text/plain",
			[artifactNameHeader]: encodeURIComponent("spec.txt"),
		},
		body: Buffer.from("spec-v1", "utf8"),
	});
	assert.equal(uploadV1.status, 201);
	const v1 = UploadedArtifact.parse(await json(uploadV1)).artifact;

	const uploadV2 = await pupa.app.request(paths.uploadArtifact(delivery.id), {
		method: "POST",
		headers: {
			cookie: ana.client.cookie ?? "",
			[contractHeader]: contractVersion.web,
			"content-type": "text/plain",
			[artifactNameHeader]: encodeURIComponent("spec.txt"),
		},
		body: Buffer.from("spec-v2", "utf8"),
	});
	assert.equal(uploadV2.status, 201);
	const v2 = UploadedArtifact.parse(await json(uploadV2)).artifact;

	const latestList = JobArtifactList.parse(
		await json(
			await pupa.app.request(machinePaths.workspaceArtifacts(workspaceId), {
				headers: machineHeaders(),
			}),
		),
	);
	assert.deepEqual(
		latestList.artifacts.map((item) => item.id),
		[v2.id],
	);

	const explicitV1List = JobArtifactList.parse(
		await json(
			await pupa.app.request(
				`${machinePaths.workspaceArtifacts(workspaceId)}?ids=${v1.id}`,
				{ headers: machineHeaders() },
			),
		),
	);
	assert.deepEqual(
		explicitV1List.artifacts.map((item) => item.id),
		[v1.id],
	);
	assert.equal(explicitV1List.artifacts[0]?.version, 1);
});

test("publishOutboxAndPushServerWorkspace refuses truncated scans and uninitialized cold workers without wiping remote manifest", async (t) => {
	const dir = tempDir();
	const store = await openSqliteStore(join(dir, "pupa.db"));
	t.after(() => store.close());
	const objectStore = createDirectoryObjectStore({ dataDir: dir });
	t.after(() => objectStore.close());

	const deliveryId = newId.delivery();
	const memberId = newId.member();
	const workspaceId = newId.workspace();
	const nowIso = "2026-12-05T12:00:00.000Z";
	await store.insertDelivery({
		id: deliveryId,
		orgId: defaultOrgId,
		title: "Scan guard",
		brief: "",
		ownerId: memberId,
		createdAt: nowIso,
	});
	await store.insertWorkspace({
		id: workspaceId,
		deliveryId,
		memberId,
		hostKind: "server",
		machineId: null,
		backing: { kind: "remote-desk" },
		syncMode: "auto",
		createdAt: nowIso,
		updatedAt: nowIso,
	});
	const blobBytes = Buffer.from("keep-me", "utf8");
	const blobSha = sha256Of(blobBytes);
	await objectStore.putObject(
		objectStore.workspaceBlobKey(workspaceId, blobSha),
		blobBytes,
		"text/plain",
	);
	const committed = await store.commitWorkspaceManifest({
		id: workspaceId,
		expectedRevision: 0,
		files: [
			{
				path: "keep.txt",
				bytes: blobBytes.byteLength,
				sha256: blobSha,
				mediaType: "text/plain",
			},
		],
		syncedAt: nowIso,
	});
	assert.equal(committed.ok, true);
	if (!committed.ok) return;

	// Cold worker without local workspace directory must fail cleanly AND must not
	// materialize an empty directory that would let a second push wipe remoteRevision 1.
	const coldRoot = join(dir, "cold-worker", workspaceId);
	const coldWs = executionWorkspace({ id: workspaceId, rootPath: coldRoot });
	await assert.rejects(
		publishOutboxAndPushServerWorkspace({
			store,
			objectStore,
			append: async () => {},
			workspace: committed.workspace,
			executionWs: coldWs,
			agentId: memberId,
			runId: null,
			publishOutbox: true,
			pushDesk: true,
			forceCommit: true,
			nowIso,
		}),
		WorkspaceNotInitializedError,
	);
	assert.equal(existsSync(coldRoot), false);
	assert.equal((await store.workspace(workspaceId))?.remoteRevision, 1);

	// Warm worker whose scan hits limits must throw WorkspaceScanLimitError and
	// leave the remote manifest untouched.
	const warmRoot = join(dir, "warm-worker", workspaceId);
	const warmWs = executionWorkspace({ id: workspaceId, rootPath: warmRoot });
	await pullServerWorkspace({
		store,
		objectStore,
		workspace: committed.workspace,
		executionWs: warmWs,
	});
	writeFileSync(join(warmRoot, "extra.txt"), "extra-file");
	await assert.rejects(
		publishOutboxAndPushServerWorkspace({
			store,
			objectStore,
			append: async () => {},
			workspace: committed.workspace,
			executionWs: warmWs,
			agentId: memberId,
			runId: null,
			publishOutbox: false,
			pushDesk: true,
			forceCommit: true,
			scanOptions: { maxFiles: 1 },
			nowIso,
		}),
		WorkspaceScanLimitError,
	);
	const after = await store.workspace(workspaceId);
	assert.equal(after?.remoteRevision, 1);
	assert.deepEqual(
		after?.manifest.map((entry) => entry.path),
		["keep.txt"],
	);

	// Mutating a file between scan and blob upload must abort before writing
	// mismatched bytes under the old SHA-256 key.
	const racingRoot = join(dir, "racing-worker", workspaceId);
	const racingWs = executionWorkspace({
		id: workspaceId,
		rootPath: racingRoot,
	});
	await pullServerWorkspace({
		store,
		objectStore,
		workspace: committed.workspace,
		executionWs: racingWs,
	});
	writeFileSync(join(racingRoot, "a.txt"), "first-file");
	writeFileSync(join(racingRoot, "b.txt"), "second-before-mutation");
	const originalBSha = sha256Of(Buffer.from("second-before-mutation", "utf8"));
	const racingObjectStore = {
		...objectStore,
		putObject: async (key: string, bytes: Uint8Array, contentType: string) => {
			if (
				key ===
				objectStore.workspaceBlobKey(
					workspaceId,
					sha256Of(Buffer.from("first-file", "utf8")),
				)
			) {
				// Simulate an agent modifying b.txt while a.txt is uploading.
				writeFileSync(join(racingRoot, "b.txt"), "second-mutated-mid-push");
			}
			await objectStore.putObject(key, bytes, contentType);
		},
	};
	await assert.rejects(
		publishOutboxAndPushServerWorkspace({
			store,
			objectStore: racingObjectStore,
			append: async () => {},
			workspace: committed.workspace,
			executionWs: racingWs,
			agentId: memberId,
			runId: null,
			publishOutbox: false,
			pushDesk: true,
			forceCommit: true,
			nowIso,
		}),
		WorkspaceFileChangedError,
	);
	assert.equal(
		await objectStore.readObject(
			objectStore.workspaceBlobKey(workspaceId, originalBSha),
		),
		undefined,
		"mutated bytes must never be stored under the stale SHA-256 key",
	);
	assert.equal((await store.workspace(workspaceId))?.remoteRevision, 1);
});

test("server manual pull during an active run queues behind the run and stages 244-byte CJK artifact names", async (t) => {
	let enteredTurn2!: () => void;
	const turn2Entered = new Promise<void>((resolve) => {
		enteredTurn2 = resolve;
	});
	let releaseTurn2!: () => void;
	const turn2Release = new Promise<void>((resolve) => {
		releaseTurn2 = resolve;
	});

	let turn = 0;
	let sawInProgressAfterPullRequest = "";
	let sawLongChineseArtifact = "";
	const longChineseName = `${"中".repeat(80)}.pdf`;
	assert.equal(Buffer.byteLength(longChineseName, "utf8"), 244);

	const pupa = await startPupa({
		runner: async (request) => {
			turn += 1;
			if (turn === 1) {
				writeFileSync(join(request.workspace.rootPath, "draft.txt"), "v1-seed");
				return { reply: "Seeded v1." };
			}
			sawLongChineseArtifact = readFileSync(
				join(request.workspace.inboxPath, longChineseName),
				"utf8",
			);
			writeFileSync(
				join(request.workspace.rootPath, "draft.txt"),
				"v2-in-progress-edit",
			);
			enteredTurn2();
			await turn2Release;
			sawInProgressAfterPullRequest = readFileSync(
				join(request.workspace.rootPath, "draft.txt"),
				"utf8",
			);
			return { reply: "Finished v2." };
		},
	});
	t.after(() => pupa.close());

	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, {
		title: "Serialized pull + CJK filename",
	});
	await addAgent(ana.client, delivery.id, "claude", { kind: "server" });

	// Upload a 244-byte UTF-8 CJK filename artifact (would ENAMETOOLONG if temp file appends suffix to full basename).
	const uploadRes = await pupa.app.request(paths.uploadArtifact(delivery.id), {
		method: "POST",
		headers: {
			cookie: ana.client.cookie ?? "",
			[contractHeader]: contractVersion.web,
			"content-type": "application/pdf",
			[artifactNameHeader]: encodeURIComponent(longChineseName),
		},
		body: Buffer.from("cjk-pdf-payload", "utf8"),
	});
	assert.equal(uploadRes.status, 201);

	// Turn 1 establishes remoteRevision = 1 ("v1-seed").
	await say(ana.client, delivery.id, "@claude seed v1");
	const afterTurn1 = await readEvents(ana.client, delivery.id, finishedRuns(1));
	const ws = [
		...afterTurn1.reduce(reduceRoom, emptyRoom).workspaces.values(),
	][0];
	assert.ok(ws);
	assert.equal(ws.remoteRevision, 1);

	// Turn 2 starts editing draft.txt to "v2-in-progress-edit" and pauses.
	await say(ana.client, delivery.id, "@claude edit v2");
	await turn2Entered;

	// Clicking Pull while Turn 2 is active must queue (202) instead of overwriting draft.txt back to "v1-seed".
	const pullRes = await ana.client.post(
		paths.syncWorkspace(delivery.id, ws.id),
		{ direction: "pull" },
	);
	assert.equal(pullRes.status, 202);
	const pullBody = WorkspaceSyncResponse.parse(await json(pullRes));
	assert.equal(pullBody.status, "queued");

	// Give the worker loop a tick to verify it does NOT clobber draft.txt while Turn 2 is active.
	await new Promise((resolve) => setTimeout(resolve, 60));
	releaseTurn2();

	// Wait for Turn 2 to finish (revision 2) AND for the queued pull to emit workspace.updated at revision 2.
	const finalEvents = await readEvents(
		ana.client,
		delivery.id,
		(list) =>
			finishedRuns(2)(list) &&
			list.filter(
				(e) =>
					e.kind === "workspace.updated" &&
					e.workspaceId === ws.id &&
					e.remoteRevision === 2,
			).length >= 2,
	);
	assert.equal(sawLongChineseArtifact, "cjk-pdf-payload");
	assert.equal(sawInProgressAfterPullRequest, "v2-in-progress-edit");
	assert.equal(
		finalEvents.reduce(reduceRoom, emptyRoom).workspaces.get(ws.id)
			?.remoteRevision,
		2,
	);
});

test("publishRoomArtifact rolls back metadata and object on append failure, and server outbox publisher preserves modified files", async (t) => {
	const dir = tempDir();
	const store = await openSqliteStore(join(dir, "pupa.db"));
	t.after(() => store.close());
	const objectStore = createDirectoryObjectStore({ dataDir: dir });
	t.after(() => objectStore.close());

	const deliveryId = newId.delivery();
	const memberId = newId.member();
	const workspaceId = newId.workspace();
	const nowIso = "2026-12-05T12:00:00.000Z";
	await store.insertDelivery({
		id: deliveryId,
		orgId: defaultOrgId,
		title: "Atomic publish",
		brief: "",
		ownerId: memberId,
		createdAt: nowIso,
	});
	const ws = await store.insertWorkspace({
		id: workspaceId,
		deliveryId,
		memberId,
		hostKind: "server",
		machineId: null,
		backing: { kind: "remote-desk" },
		syncMode: "auto",
		createdAt: nowIso,
		updatedAt: nowIso,
	});

	// If room append fails inside the transaction, neither the DB row nor the
	// object may persist, and a retry must start cleanly at version 1.
	await assert.rejects(
		publishRoomArtifact({
			store,
			objectStore,
			append: async () => {
				throw new Error("simulated append failure");
			},
			deliveryId,
			name: "spec.txt",
			mediaType: "text/plain",
			bytes: Buffer.from("v1-bytes", "utf8"),
			createdBy: memberId,
			runId: null,
			workspaceId: null,
			nowIso,
		}),
		/simulated append failure/,
	);
	assert.deepEqual(await store.latestRoomArtifacts(deliveryId), []);

	const retried = await publishRoomArtifact({
		store,
		objectStore,
		append: async () => {},
		deliveryId,
		name: "spec.txt",
		mediaType: "text/plain",
		bytes: Buffer.from("v1-bytes", "utf8"),
		createdBy: memberId,
		runId: null,
		workspaceId: null,
		nowIso,
	});
	assert.equal(retried.version, 1);

	// Server-side outbox publication must preserve a file rewritten while publish is in flight.
	const wsRoot = join(dir, "server-outbox", workspaceId);
	const executionWs = executionWorkspace({ id: workspaceId, rootPath: wsRoot });
	mkdirSync(executionWs.outboxPath, { recursive: true });
	const outFile = join(executionWs.outboxPath, "deliverable.txt");
	writeFileSync(outFile, "outbox-v1");
	const result = await publishOutboxAndPushServerWorkspace({
		store,
		objectStore,
		append: async () => {
			writeFileSync(outFile, "outbox-v2-concurrent-edit");
		},
		workspace: ws,
		executionWs,
		agentId: memberId,
		runId: null,
		publishOutbox: true,
		pushDesk: false,
		nowIso,
	});
	assert.equal(result.published.length, 1);
	assert.equal(readFileSync(outFile, "utf8"), "outbox-v2-concurrent-edit");

	// Aborting during an in-flight object upload must fence artifact metadata,
	// preserve the outbox file, and refuse committing the desk manifest.
	const abortController = new AbortController();
	const abortRoot = join(dir, "aborted-run", workspaceId);
	const abortWs = executionWorkspace({ id: workspaceId, rootPath: abortRoot });
	mkdirSync(abortWs.outboxPath, { recursive: true });
	const pendingOutbox = join(abortWs.outboxPath, "aborted-artifact.txt");
	writeFileSync(pendingOutbox, "should-not-publish");
	writeFileSync(join(abortWs.rootPath, "desk.txt"), "should-not-commit");
	let uploadedArtifactKey = "";
	const abortingObjectStore = {
		...objectStore,
		putObject: async (key: string, bytes: Uint8Array, contentType: string) => {
			uploadedArtifactKey = key;
			await objectStore.putObject(key, bytes, contentType);
			abortController.abort();
		},
	};
	await assert.rejects(
		publishOutboxAndPushServerWorkspace({
			store,
			objectStore: abortingObjectStore,
			append: async () => {},
			signal: abortController.signal,
			workspace: ws,
			executionWs: abortWs,
			agentId: memberId,
			runId: newId.run(),
			publishOutbox: true,
			pushDesk: true,
			nowIso,
		}),
		WorkspaceSyncAbortedError,
	);
	assert.equal(
		(await store.latestRoomArtifacts(deliveryId)).some(
			(item) => item.name === "aborted-artifact.txt",
		),
		false,
	);
	assert.equal(await objectStore.readObject(uploadedArtifactKey), undefined);
	assert.equal(existsSync(pendingOutbox), true);
	assert.equal((await store.workspace(workspaceId))?.remoteRevision, 0);

	// A stale baseline workspace must fail with WorkspaceManifestConflictError
	// rather than blindly overwriting a newer revision committed by subsequent work.
	const newerBlob = Buffer.from("newer-work", "utf8");
	const newerSha = sha256Of(newerBlob);
	await objectStore.putObject(
		objectStore.workspaceBlobKey(workspaceId, newerSha),
		newerBlob,
		"text/plain",
	);
	const advanced = await store.commitWorkspaceManifest({
		id: workspaceId,
		expectedRevision: 0,
		files: [
			{
				path: "newer.txt",
				bytes: newerBlob.byteLength,
				sha256: newerSha,
				mediaType: "text/plain",
			},
		],
		syncedAt: nowIso,
	});
	assert.equal(advanced.ok, true);

	await assert.rejects(
		publishOutboxAndPushServerWorkspace({
			store,
			objectStore,
			append: async () => {},
			workspace: ws, // stale remoteRevision: 0
			executionWs: abortWs,
			agentId: memberId,
			runId: newId.run(),
			publishOutbox: false,
			pushDesk: true,
			nowIso,
		}),
		WorkspaceManifestConflictError,
	);
	const currentWs = await store.workspace(workspaceId);
	assert.equal(currentWs?.remoteRevision, 1);
	assert.deepEqual(
		currentWs?.manifest.map((entry) => entry.path),
		["newer.txt"],
	);

	// Missing or corrupted manifest blobs must fail pullServerWorkspace BEFORE
	// writing synced-manifest.json so a storage outage can never turn into a
	// destructive push.
	const missingRoot = join(dir, "missing-blob-worker", workspaceId);
	const missingWs = executionWorkspace({
		id: workspaceId,
		rootPath: missingRoot,
	});
	await objectStore.deleteObject(
		objectStore.workspaceBlobKey(workspaceId, newerSha),
	);
	assert.ok(currentWs);
	await assert.rejects(
		pullServerWorkspace({
			store,
			objectStore,
			workspace: currentWs,
			executionWs: missingWs,
		}),
		WorkspaceBlobUnavailableError,
	);
	assert.equal(
		existsSync(join(missingWs.scratchDir, "synced-manifest.json")),
		false,
	);
	await assert.rejects(
		publishOutboxAndPushServerWorkspace({
			store,
			objectStore,
			append: async () => {},
			workspace: currentWs,
			executionWs: missingWs,
			agentId: memberId,
			runId: null,
			publishOutbox: false,
			pushDesk: true,
			forceCommit: true,
			nowIso,
		}),
		WorkspaceNotInitializedError,
	);
	assert.deepEqual(
		(await store.workspace(workspaceId))?.manifest.map((entry) => entry.path),
		["newer.txt"],
	);

	// An untracked local directory colliding with a required manifest file path
	// must fail pullServerWorkspace before writing synced-manifest.json.
	await objectStore.putObject(
		objectStore.workspaceBlobKey(workspaceId, newerSha),
		newerBlob,
		"text/plain",
	);
	const conflictRoot = join(dir, "dir-conflict-worker", workspaceId);
	const conflictWs = executionWorkspace({
		id: workspaceId,
		rootPath: conflictRoot,
	});
	mkdirSync(join(conflictWs.rootPath, "newer.txt"), { recursive: true });
	writeFileSync(join(conflictWs.rootPath, "newer.txt", "nested.txt"), "local");
	await assert.rejects(
		pullServerWorkspace({
			store,
			objectStore,
			workspace: currentWs,
			executionWs: conflictWs,
		}),
		WorkspaceUnsafeDestinationError,
	);
	assert.equal(
		existsSync(join(conflictWs.scratchDir, "synced-manifest.json")),
		false,
	);
});

test("machine artifact publication fences stale epochs/cancelled runs and handles idempotent retries without clobbering newer versions", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());

	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, {
		title: "Machine artifact fence and idempotency",
	});
	const created = await createMachine(ana.client, "Fenced Laptop");
	const machineHeaders = (extra: Record<string, string> = {}) => ({
		authorization: `Bearer ${created.token}`,
		[contractHeader]: String(contractVersion.machine),
		...extra,
	});
	const conn = newId.machineConnection();
	assert.equal(
		(
			await pupa.app.request(machinePaths.heartbeat, {
				method: "POST",
				headers: machineHeaders({ "content-type": "application/json" }),
				body: JSON.stringify({
					connectionId: conn,
					register: true,
					contractVersion: String(contractVersion.machine),
					programs: readyReport(),
					runs: [],
				}),
			})
		).status,
		200,
	);

	const addRes = await ana.client.post(paths.agents(delivery.id), {
		handle: "pub-bot",
		displayName: "Pub Bot",
		runner: "claude-code",
		model: "claude-sonnet-5-5",
		host: {
			kind: "machine",
			machineId: created.machine.id,
			acceptsRoomCommands: true,
		},
		workspace: { backing: { kind: "remote-desk" }, syncMode: "manual" },
	});
	assert.equal(addRes.status, 201);
	const { memberId } = AddAgentResponse.parse(await json(addRes));

	await say(ana.client, delivery.id, "@pub-bot publish report");
	const pull = MachinePullResponse.parse(
		await json(
			await pupa.app.request(machinePaths.pull, {
				method: "POST",
				headers: machineHeaders({ "content-type": "application/json" }),
				body: JSON.stringify({
					connectionId: conn,
					freeSlots: 1,
					waitMs: 5_000,
				}),
			}),
		),
	);
	assert.equal(pull.jobs.length, 1);
	const job = pull.jobs[0];
	assert.ok(job);
	const workspaceId = job.workspace.id;
	const epoch = job.epoch ?? 1;

	// Wrong epoch must be fenced (409).
	const staleEpochRes = await pupa.app.request(
		machinePaths.publishWorkspaceArtifact(workspaceId),
		{
			method: "POST",
			headers: machineHeaders({
				"content-type": "text/plain",
				[artifactNameHeader]: encodeURIComponent("report.txt"),
				[artifactRunHeader]: job.runId,
				[machineRunEpochHeader]: String(epoch + 1),
				[machineIdempotencyKeyHeader]: "stale-epoch-key",
			}),
			body: Buffer.from("stale-epoch-payload", "utf8"),
		},
	);
	assert.equal(staleEpochRes.status, 409);

	// Matching active run + epoch publishes v1.
	const v1Key = "run-v1-idempotency-key";
	const v1Res = await pupa.app.request(
		machinePaths.publishWorkspaceArtifact(workspaceId),
		{
			method: "POST",
			headers: machineHeaders({
				"content-type": "text/plain",
				[artifactNameHeader]: encodeURIComponent("report.txt"),
				[artifactRunHeader]: job.runId,
				[machineRunEpochHeader]: String(epoch),
				[machineIdempotencyKeyHeader]: v1Key,
			}),
			body: Buffer.from("v1-payload", "utf8"),
		},
	);
	assert.equal(v1Res.status, 201);
	const v1 = PublishedWorkspaceArtifact.parse(await json(v1Res)).artifact;
	assert.equal(v1.version, 1);
	assert.equal(v1.runId, job.runId);

	// Human uploads v2 for the same filename before the machine retries its lost v1 response.
	const v2Upload = await pupa.app.request(paths.uploadArtifact(delivery.id), {
		method: "POST",
		headers: {
			cookie: ana.client.cookie ?? "",
			[contractHeader]: contractVersion.web,
			"content-type": "text/plain",
			[artifactNameHeader]: encodeURIComponent("report.txt"),
		},
		body: Buffer.from("v2-human-update", "utf8"),
	});
	assert.equal(v2Upload.status, 201);
	const v2 = UploadedArtifact.parse(await json(v2Upload)).artifact;
	assert.equal(v2.version, 2);

	// Retrying v1 with the same idempotency key returns the already-committed v1
	// without minting v3 or overriding v2 as latest.
	const retryRes = await pupa.app.request(
		machinePaths.publishWorkspaceArtifact(workspaceId),
		{
			method: "POST",
			headers: machineHeaders({
				"content-type": "text/plain",
				[artifactNameHeader]: encodeURIComponent("report.txt"),
				[artifactRunHeader]: job.runId,
				[machineRunEpochHeader]: String(epoch),
				[machineIdempotencyKeyHeader]: v1Key,
			}),
			body: Buffer.from("v1-payload", "utf8"),
		},
	);
	assert.equal(retryRes.status, 201);
	const retried = PublishedWorkspaceArtifact.parse(
		await json(retryRes),
	).artifact;
	assert.equal(retried.id, v1.id);
	assert.equal(retried.version, 1);

	const latestList = JobArtifactList.parse(
		await json(
			await pupa.app.request(machinePaths.workspaceArtifacts(workspaceId), {
				headers: machineHeaders(),
			}),
		),
	);
	assert.deepEqual(
		latestList.artifacts.map((item) => [item.id, item.version]),
		[[v2.id, 2]],
	);

	// Cancelling the run must fence any new publication and manifest commit from that run (409).
	const cancelRes = await ana.client.post(
		paths.cancelRun(delivery.id, job.runId),
		{},
	);
	assert.equal(cancelRes.status, 202);
	const afterCancelRes = await pupa.app.request(
		machinePaths.publishWorkspaceArtifact(workspaceId),
		{
			method: "POST",
			headers: machineHeaders({
				"content-type": "text/plain",
				[artifactNameHeader]: encodeURIComponent("late.txt"),
				[artifactRunHeader]: job.runId,
				[machineRunEpochHeader]: String(epoch),
				[machineIdempotencyKeyHeader]: "after-cancel-key",
			}),
			body: Buffer.from("should-be-fenced", "utf8"),
		},
	);
	assert.equal(afterCancelRes.status, 409);

	const staleManifestRes = await pupa.app.request(
		machinePaths.commitWorkspaceManifest(workspaceId),
		{
			method: "POST",
			headers: machineHeaders({
				"content-type": "application/json",
				[artifactRunHeader]: job.runId,
				[machineRunEpochHeader]: String(epoch),
			}),
			body: JSON.stringify({ expectedRevision: 0, files: [] }),
		},
	);
	assert.equal(staleManifestRes.status, 409);

	// Standalone manual manifest commit (without runId) remains allowed.
	const manualManifestRes = await pupa.app.request(
		machinePaths.commitWorkspaceManifest(workspaceId),
		{
			method: "POST",
			headers: machineHeaders({ "content-type": "application/json" }),
			body: JSON.stringify({ expectedRevision: 0, files: [] }),
		},
	);
	assert.equal(manualManifestRes.status, 200);

	// Suppress unused memberId warning while keeping assertion meaningful.
	assert.ok(memberId);
});

test("server workspace sync renews long-running claims, fences stale workers, and deduplicates outbox artifacts across reclaims", async (t) => {
	const dir = tempDir();
	const store = await openSqliteStore(join(dir, "store.sqlite"));
	t.after(() => store.close());
	const baseObjectStore = createDirectoryObjectStore({ dataDir: dir });

	const deliveryId = newId.delivery();
	const memberId = newId.member();
	const workspaceId = newId.workspace();
	const nowIso = "2026-04-01T00:00:00.000Z";
	await store.insertDelivery({
		id: deliveryId,
		orgId: defaultOrgId,
		title: "Multi-worker Server Sync",
		brief: "Verify claim renewal and fencing",
		ownerId: memberId,
		createdAt: nowIso,
	});
	const ws = await store.insertWorkspace({
		id: workspaceId,
		deliveryId,
		memberId,
		hostKind: "server",
		machineId: null,
		backing: { kind: "remote-desk" },
		syncMode: "manual",
		createdAt: nowIso,
		updatedAt: nowIso,
	});

	// Part 1: Two workers sharing a workspace directory where sync1 is reclaimed
	// mid-flight: stale claim is fenced from publishing/deleting active blobs, and
	// re-publishing the same outbox file under the same syncId is idempotent.
	const sharedRoot = serverWorkspaceRoot(dir, workspaceId);
	const sharedWs = executionWorkspace({
		id: workspaceId,
		rootPath: sharedRoot,
	});
	mkdirSync(sharedWs.outboxPath, { recursive: true });
	const outboxFile = join(sharedWs.outboxPath, "brief.txt");
	writeFileSync(outboxFile, "shared-outbox-v1", "utf8");

	const sync1 = await store.enqueueWorkspaceSync({
		id: newId.workspaceSync(),
		workspaceId,
		deliveryId,
		machineId: null,
		direction: "push",
		requestedBy: memberId,
		createdAt: nowIso,
	});
	const [claim1] = await store.claimPendingServerWorkspaceSyncs(
		"worker-1",
		"2026-04-01T00:00:01.000Z",
		"2026-04-01T00:00:00.000Z",
	);
	assert.ok(claim1);

	// Worker 2 reclaims sync1 before Worker 1 commits.
	const [claim2] = await store.claimPendingServerWorkspaceSyncs(
		"worker-2",
		"2026-04-01T00:01:00.000Z",
		"2026-04-01T00:00:30.000Z",
	);
	assert.ok(claim2);
	assert.equal(claim2.claimEpoch, 2);

	const assertClaim = (owner: string, epoch: number) => async () => {
		const renewed = await store.renewServerWorkspaceSync({
			syncId: sync1.id,
			claimOwner: owner,
			claimEpoch: epoch,
			updatedAt: "2026-04-01T00:01:01.000Z",
		});
		if (renewed === undefined) {
			throw new WorkspaceSyncAbortedError();
		}
	};

	// Stale Worker 1 (epoch 1) is fenced before publishing anything or removing the outbox file.
	await assert.rejects(
		publishOutboxAndPushServerWorkspace({
			store,
			objectStore: baseObjectStore,
			append: async () => {},
			assertActive: assertClaim("worker-1", claim1.claimEpoch),
			syncId: sync1.id,
			workspace: ws,
			executionWs: sharedWs,
			agentId: memberId,
			runId: null,
			publishOutbox: true,
			pushDesk: false,
			nowIso: "2026-04-01T00:01:01.000Z",
		}),
		WorkspaceSyncAbortedError,
	);
	assert.equal((await store.latestRoomArtifacts(deliveryId)).length, 0);
	assert.equal(existsSync(outboxFile), true);

	// Active Worker 2 (epoch 2) publishes v1 cleanly.
	const worker2Publish = await publishOutboxAndPushServerWorkspace({
		store,
		objectStore: baseObjectStore,
		append: async () => {},
		assertActive: assertClaim("worker-2", claim2.claimEpoch),
		syncId: sync1.id,
		workspace: ws,
		executionWs: sharedWs,
		agentId: memberId,
		runId: null,
		publishOutbox: true,
		pushDesk: false,
		nowIso: "2026-04-01T00:01:02.000Z",
	});
	assert.equal(worker2Publish.published.length, 1);
	const firstPublished = worker2Publish.published[0];
	assert.ok(firstPublished);
	assert.equal(firstPublished.version, 1);
	const committedRow = await store.roomArtifact(deliveryId, firstPublished.id);
	assert.ok(committedRow);
	assert.equal(existsSync(outboxFile), false);

	// Even if Worker 2 crashed before deleting the outbox file and Worker 3
	// reclaimed sync1 (epoch 3), re-publishing the same file with the same syncId
	// reuses v1 idempotently without minting v2 and keeps the committed blob intact.
	writeFileSync(outboxFile, "shared-outbox-v1", "utf8");
	const [claim3] = await store.claimPendingServerWorkspaceSyncs(
		"worker-3",
		"2026-04-01T00:02:00.000Z",
		"2026-04-01T00:01:30.000Z",
	);
	assert.ok(claim3);
	assert.equal(claim3.claimEpoch, 3);
	const worker3Publish = await publishOutboxAndPushServerWorkspace({
		store,
		objectStore: baseObjectStore,
		append: async () => {},
		assertActive: async () => {
			const renewed = await store.renewServerWorkspaceSync({
				syncId: sync1.id,
				claimOwner: "worker-3",
				claimEpoch: claim3.claimEpoch,
				updatedAt: "2026-04-01T00:02:01.000Z",
			});
			if (renewed === undefined) throw new WorkspaceSyncAbortedError();
		},
		syncId: sync1.id,
		workspace: ws,
		executionWs: sharedWs,
		agentId: memberId,
		runId: null,
		publishOutbox: true,
		pushDesk: false,
		nowIso: "2026-04-01T00:02:01.000Z",
	});
	assert.equal(worker3Publish.published.length, 1);
	assert.equal(worker3Publish.published[0]?.id, committedRow.id);
	assert.equal(worker3Publish.published[0]?.version, 1);
	assert.equal(
		Buffer.from(
			(await baseObjectStore.readObject(committedRow.objectKey)) ?? [],
		).toString("utf8"),
		"shared-outbox-v1",
	);
	await store.completeServerWorkspaceSync({
		syncId: sync1.id,
		claimOwner: "worker-3",
		claimEpoch: claim3.claimEpoch,
		ok: true,
		updatedAt: "2026-04-01T00:02:02.000Z",
	});

	// Part 2: Two live worker coordinators sharing the store and workspace dir.
	// A sync lasting longer than serverSyncLeaseTtlMs renews its claim so the
	// second worker never reclaims it or creates a duplicate artifact version.
	let putCount = 0;
	const slowObjectStore: ObjectStore = {
		...baseObjectStore,
		putObject: async (key, bytes, mediaType) => {
			putCount += 1;
			await new Promise((resolve) => setTimeout(resolve, 450));
			await baseObjectStore.putObject(key, bytes, mediaType);
		},
	};
	const streamA = createLocalEventStream({ store, nodeId: "worker-node-a" });
	const streamB = createLocalEventStream({ store, nodeId: "worker-node-b" });
	const rooms = await openRooms({
		store,
		log: quietLog,
		eventStream: streamA,
		reconcileStartup: false,
	});
	t.after(() => rooms.close());

	const emptyRunners = {
		"claude-code": async () => ({ reply: "" }),
		codex: async () => ({ reply: "" }),
		cursor: async () => ({ reply: "" }),
		antigravity: async () => ({ reply: "" }),
	};
	const workerA = createDurableRunCoordinator({
		store,
		rooms,
		eventStream: streamA,
		objectStore: slowObjectStore,
		runners: emptyRunners,
		log: quietLog,
		dataDir: dir,
		role: "worker",
		graceMs: 300,
		serverSyncLeaseTtlMs: 200,
	});
	t.after(() => workerA.shutdown());
	const workerB = createDurableRunCoordinator({
		store,
		rooms,
		eventStream: streamB,
		objectStore: slowObjectStore,
		runners: emptyRunners,
		log: quietLog,
		dataDir: dir,
		role: "worker",
		graceMs: 300,
		serverSyncLeaseTtlMs: 200,
	});
	t.after(() => workerB.shutdown());

	writeFileSync(join(sharedWs.outboxPath, "long-sync.txt"), "slow-payload");
	const longSync = await store.enqueueWorkspaceSync({
		id: newId.workspaceSync(),
		workspaceId,
		deliveryId,
		machineId: null,
		direction: "push",
		requestedBy: memberId,
		createdAt: new Date().toISOString(),
	});
	await streamA.publishControl({
		kind: "run.wakeup",
		hostKind: "server",
		machineId: null,
	});
	await streamB.publishControl({
		kind: "run.wakeup",
		hostKind: "server",
		machineId: null,
	});

	await eventually(async () => {
		const current = await store.workspaceSync(longSync.id);
		return current?.status === "completed";
	}, "slow server sync completes via claim renewal without reclamation");

	const settled = await store.workspaceSync(longSync.id);
	assert.equal(settled?.status, "completed");
	assert.equal(settled?.claimEpoch, 1);
	const artifacts = await store.latestRoomArtifacts(deliveryId);
	const longArt = artifacts.find((item) => item.name === "long-sync.txt");
	assert.ok(longArt);
	assert.equal(longArt.version, 1);
	assert.equal(putCount, 1);
});

test("server workspace push and pull preserve executable bits across fresh workers and mode-only toggles", async (t) => {
	if (process.platform === "win32") {
		t.skip("POSIX executable bits are not supported on win32");
		return;
	}
	const dir = tempDir();
	const store = await openSqliteStore(join(dir, "store.sqlite"));
	t.after(() => store.close());
	const objectStore = createDirectoryObjectStore({ dataDir: dir });

	const deliveryId = newId.delivery();
	const memberId = newId.member();
	const workspaceId = newId.workspace();
	const nowIso = "2026-04-01T00:00:00.000Z";
	await store.insertDelivery({
		id: deliveryId,
		orgId: defaultOrgId,
		title: "Executable Desk Snapshot",
		brief: "Verify executable bit round-trip on server workers",
		ownerId: memberId,
		createdAt: nowIso,
	});
	const initialWs = await store.insertWorkspace({
		id: workspaceId,
		deliveryId,
		memberId,
		hostKind: "server",
		machineId: null,
		backing: { kind: "remote-desk" },
		syncMode: "auto",
		createdAt: nowIso,
		updatedAt: nowIso,
	});

	const worker1Ws = executionWorkspace({
		id: workspaceId,
		rootPath: join(dir, "worker-1", workspaceId),
	});
	const worker2Ws = executionWorkspace({
		id: workspaceId,
		rootPath: join(dir, "worker-2", workspaceId),
	});
	mkdirSync(worker1Ws.rootPath, { recursive: true });
	const script1 = join(worker1Ws.rootPath, "build.sh");
	const doc1 = join(worker1Ws.rootPath, "notes.txt");
	writeFileSync(script1, "#!/bin/sh\necho build\n", { mode: 0o755 });
	chmodSync(script1, 0o755);
	writeFileSync(doc1, "plain text\n", { mode: 0o644 });
	chmodSync(doc1, 0o644);

	const pushed1 = await publishOutboxAndPushServerWorkspace({
		store,
		objectStore,
		append: async () => {},
		workspace: initialWs,
		executionWs: worker1Ws,
		agentId: memberId,
		runId: null,
		publishOutbox: false,
		pushDesk: true,
		nowIso,
	});
	assert.equal(pushed1.workspace.remoteRevision, 1);
	assert.equal(
		pushed1.workspace.manifest.find((f) => f.path === "build.sh")?.executable,
		true,
	);
	assert.equal(
		pushed1.workspace.manifest.find((f) => f.path === "notes.txt")?.executable,
		undefined,
	);

	// Cold worker 2 pulls snapshot -> build.sh is 0o700 (executable), notes.txt is 0o600.
	await pullServerWorkspace({
		store,
		objectStore,
		workspace: pushed1.workspace,
		executionWs: worker2Ws,
		pullDesk: true,
		pullArtifacts: false,
	});
	assert.equal(
		statSync(join(worker2Ws.rootPath, "build.sh")).mode & 0o777,
		0o700,
	);
	assert.equal(
		statSync(join(worker2Ws.rootPath, "notes.txt")).mode & 0o777,
		0o600,
	);

	// Mode-only chmod -x on worker 1 commits rev 2 and clears execute bit on worker 2.
	chmodSync(script1, 0o644);
	const pushed2 = await publishOutboxAndPushServerWorkspace({
		store,
		objectStore,
		append: async () => {},
		workspace: pushed1.workspace,
		executionWs: worker1Ws,
		agentId: memberId,
		runId: null,
		publishOutbox: false,
		pushDesk: true,
		nowIso: "2026-04-01T00:01:00.000Z",
	});
	assert.equal(pushed2.workspace.remoteRevision, 2);
	assert.equal(
		pushed2.workspace.manifest.find((f) => f.path === "build.sh")?.executable,
		undefined,
	);

	await pullServerWorkspace({
		store,
		objectStore,
		workspace: pushed2.workspace,
		executionWs: worker2Ws,
		pullDesk: true,
		pullArtifacts: false,
	});
	assert.equal(
		statSync(join(worker2Ws.rootPath, "build.sh")).mode & 0o777,
		0o600,
	);

	// Mode-only chmod +x on worker 1 commits rev 3 and restores 0o700 on worker 2.
	chmodSync(script1, 0o755);
	const pushed3 = await publishOutboxAndPushServerWorkspace({
		store,
		objectStore,
		append: async () => {},
		workspace: pushed2.workspace,
		executionWs: worker1Ws,
		agentId: memberId,
		runId: null,
		publishOutbox: false,
		pushDesk: true,
		nowIso: "2026-04-01T00:02:00.000Z",
	});
	assert.equal(pushed3.workspace.remoteRevision, 3);
	await pullServerWorkspace({
		store,
		objectStore,
		workspace: pushed3.workspace,
		executionWs: worker2Ws,
		pullDesk: true,
		pullArtifacts: false,
	});
	assert.equal(
		statSync(join(worker2Ws.rootPath, "build.sh")).mode & 0o777,
		0o700,
	);

	// Stale cache push guard: worker 1 advances remote to rev 4 (adding newer.txt)
	// while worker 2 remains at rev 3 with a pending outbox artifact. Pushing from
	// worker 2 using the latest workspace record (rev 4) must reject BEFORE
	// publishing outbox artifacts or overwriting worker 1's rev 4 manifest.
	writeFileSync(join(worker1Ws.rootPath, "newer.txt"), "rev4-content");
	const pushed4 = await publishOutboxAndPushServerWorkspace({
		store,
		objectStore,
		append: async () => {},
		workspace: pushed3.workspace,
		executionWs: worker1Ws,
		agentId: memberId,
		runId: null,
		publishOutbox: false,
		pushDesk: true,
		nowIso: "2026-04-01T00:03:00.000Z",
	});
	assert.equal(pushed4.workspace.remoteRevision, 4);

	mkdirSync(worker2Ws.outboxPath, { recursive: true });
	writeFileSync(join(worker2Ws.outboxPath, "stale-draft.txt"), "stale");
	await assert.rejects(
		publishOutboxAndPushServerWorkspace({
			store,
			objectStore,
			append: async () => {},
			workspace: pushed4.workspace,
			executionWs: worker2Ws,
			agentId: memberId,
			runId: null,
			publishOutbox: true,
			pushDesk: true,
			forceCommit: true,
			nowIso: "2026-04-01T00:04:00.000Z",
		}),
		WorkspaceManifestConflictError,
	);
	assert.equal((await store.latestRoomArtifacts(deliveryId)).length, 0);
	assert.equal(existsSync(join(worker2Ws.outboxPath, "stale-draft.txt")), true);
	const latestAfterStale = await store.workspace(workspaceId);
	assert.equal(latestAfterStale?.remoteRevision, 4);
	assert.ok(
		latestAfterStale?.manifest.some((entry) => entry.path === "newer.txt"),
	);

	// Lost-marker recovery: if worker 1 committed rev 4 before crashing prior to
	// advancing its local synced-manifest.json (still at rev 3), retrying push on
	// worker 1 recognizes the exact matching snapshot and advances the marker to
	// rev 4 without bumping to rev 5 or failing with conflict.
	writeFileSync(
		join(worker1Ws.scratchDir, "synced-manifest.json"),
		JSON.stringify({ revision: 3, paths: ["build.sh", "notes.txt"] }),
	);
	const recoveredServerPush = await publishOutboxAndPushServerWorkspace({
		store,
		objectStore,
		append: async () => {},
		workspace: pushed4.workspace,
		executionWs: worker1Ws,
		agentId: memberId,
		runId: null,
		publishOutbox: false,
		pushDesk: true,
		forceCommit: true,
		nowIso: "2026-04-01T00:05:00.000Z",
	});
	assert.equal(recoveredServerPush.workspace.remoteRevision, 4);
	assert.equal(
		JSON.parse(
			readFileSync(join(worker1Ws.scratchDir, "synced-manifest.json"), "utf8"),
		).revision,
		4,
	);
});

test("inline HTTP server sync enqueues behind a remotely leased server run and rejects stale local cache pushes with 409", async (t) => {
	const dataDir = tempDir();
	const store = await openSqliteStore(join(dataDir, "store.sqlite"));
	const pupa = await startPupa({ dataDir, sharedStore: store });
	t.after(async () => {
		await pupa.close();
		await store.close();
	});
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, {
		title: "Inline Sync Distributed Claim",
	});
	const addRes = await ana.client.post(paths.agents(delivery.id), {
		handle: "sync-bot",
		displayName: "Sync Bot",
		runner: "claude-code",
		model: "claude-sonnet-5-5",
		host: { kind: "server" },
		workspace: { backing: { kind: "remote-desk" }, syncMode: "manual" },
	});
	assert.equal(addRes.status, 201);
	const { memberId } = AddAgentResponse.parse(await json(addRes));
	const ws = await store.workspaceByMember(delivery.id, memberId);
	assert.ok(ws);

	// Seed revision 1 via an initial push, then simulate another worker advancing
	// the remote manifest to revision 2 while this node's cache stays at rev 1.
	const wsRoot = serverWorkspaceRoot(dataDir, ws.id);
	mkdirSync(wsRoot, { recursive: true });
	writeFileSync(join(wsRoot, "v1.txt"), "from-node-a");
	const push1 = await ana.client.post(paths.syncWorkspace(delivery.id, ws.id), {
		direction: "push",
	});
	assert.equal(push1.status, 200);
	assert.equal(
		WorkspaceSyncResponse.parse(await json(push1)).remoteRevision,
		1,
	);

	const v2Bytes = Buffer.from("from-node-b", "utf8");
	const v2Sha = sha256Of(v2Bytes);
	await pupa.objectStore.putObject(
		pupa.objectStore.workspaceBlobKey(ws.id, v2Sha),
		v2Bytes,
		"text/plain",
	);
	const rev2 = await store.commitWorkspaceManifest({
		id: ws.id,
		expectedRevision: 1,
		files: [
			{
				path: "v2.txt",
				bytes: v2Bytes.byteLength,
				sha256: v2Sha,
				mediaType: "text/plain",
			},
		],
		syncedAt: new Date().toISOString(),
	});
	assert.equal(rev2.ok, true);

	// Push from node A's stale rev-1 cache must fail with 409 instead of overwriting rev 2.
	const stalePush = await ana.client.post(
		paths.syncWorkspace(delivery.id, ws.id),
		{ direction: "push" },
	);
	assert.equal(stalePush.status, 409);
	assert.deepEqual(
		(await store.workspace(ws.id))?.manifest.map((f) => f.path),
		["v2.txt"],
	);

	// Simulate another worker holding a leased server run in the DB (without holding
	// this process's local tryWithServerWorkspaceLock). Inline HTTP pull must enqueue
	// (202 queued) rather than writing to the shared workspace directory immediately.
	const remoteRunId = newId.run();
	const nowMs = Date.now();
	await store.insertDurableRun({
		id: remoteRunId,
		deliveryId: delivery.id,
		agentId: memberId,
		triggerMessageId: newId.message(),
		queuedSeq: 99,
		hostKind: "server",
		machineId: null,
		machineName: null,
		runner: "claude-code",
		createdAt: new Date(nowMs).toISOString(),
	});
	const leased = await store.claimServerRun(
		"remote-worker-node",
		new Date(nowMs).toISOString(),
		new Date(nowMs + 30_000).toISOString(),
	);
	assert.equal(leased?.id, remoteRunId);

	const pullWhileRemoteRun = await ana.client.post(
		paths.syncWorkspace(delivery.id, ws.id),
		{ direction: "pull" },
	);
	assert.equal(pullWhileRemoteRun.status, 202);
	const queued = WorkspaceSyncResponse.parse(await json(pullWhileRemoteRun));
	assert.equal(queued.status, "queued");
	assert.equal(existsSync(join(wsRoot, "v2.txt")), false);

	// Once the remote worker settles its run, the queued pull executes cleanly and
	// materializes v2.txt on disk.
	await store.settleDurableRun({
		runId: remoteRunId,
		epoch: leased?.leaseEpoch,
		updatedAt: new Date(nowMs + 100).toISOString(),
	});
	await eventually(async () => {
		const row = await store.workspaceSync(queued.syncId);
		return row?.status === "completed";
	}, "queued pull completes after remote run settles");
	assert.equal(readFileSync(join(wsRoot, "v2.txt"), "utf8"), "from-node-b");
});

test("pullServerWorkspace revalidates desk and inbox directories after awaited object reads against symlink swaps", async (t) => {
	const dir = tempDir();
	const store = await openSqliteStore(join(dir, "store.sqlite"));
	t.after(() => store.close());
	const baseObjectStore = createDirectoryObjectStore({ dataDir: dir });

	const deliveryId = newId.delivery();
	const memberId = newId.member();
	const workspaceId = newId.workspace();
	const nowIso = "2026-04-01T00:00:00.000Z";
	await store.insertDelivery({
		id: deliveryId,
		orgId: defaultOrgId,
		title: "Server Symlink Swap Guard",
		brief: "Verify post-await revalidation on server pulls",
		ownerId: memberId,
		createdAt: nowIso,
	});
	const ws = await store.insertWorkspace({
		id: workspaceId,
		deliveryId,
		memberId,
		hostKind: "server",
		machineId: null,
		backing: { kind: "remote-desk" },
		syncMode: "auto",
		createdAt: nowIso,
		updatedAt: nowIso,
	});

	const outsideDir = join(dir, "outside");
	mkdirSync(outsideDir, { recursive: true });
	const victimPath = join(outsideDir, "victim.txt");
	writeFileSync(victimPath, "untouched-server-external");

	const deskBytes = Buffer.from("desk-swap-payload", "utf8");
	const deskSha = sha256Of(deskBytes);
	await baseObjectStore.putObject(
		baseObjectStore.workspaceBlobKey(workspaceId, deskSha),
		deskBytes,
		"text/plain",
	);
	const committed = await store.commitWorkspaceManifest({
		id: workspaceId,
		expectedRevision: 0,
		files: [
			{
				path: "nested/victim.txt",
				bytes: deskBytes.byteLength,
				sha256: deskSha,
				mediaType: "text/plain",
			},
		],
		syncedAt: nowIso,
	});
	assert.equal(committed.ok, true);
	if (!committed.ok) return;

	// Case 1: desk parent directory swapped with symlink during objectStore.readObject.
	const deskWs = executionWorkspace({
		id: workspaceId,
		rootPath: join(dir, "worker-desk", workspaceId),
	});
	mkdirSync(join(deskWs.rootPath, "nested"), { recursive: true });
	const swappingDeskStore: ObjectStore = {
		...baseObjectStore,
		readObject: async (key, fallback) => {
			const bytes = await baseObjectStore.readObject(key, fallback);
			rmSync(join(deskWs.rootPath, "nested"), { recursive: true, force: true });
			symlinkSync(outsideDir, join(deskWs.rootPath, "nested"));
			return bytes;
		},
	};
	await assert.rejects(
		pullServerWorkspace({
			store,
			objectStore: swappingDeskStore,
			workspace: committed.workspace,
			executionWs: deskWs,
			pullDesk: true,
			pullArtifacts: false,
		}),
		WorkspaceUnsafeDestinationError,
	);
	assert.equal(readFileSync(victimPath, "utf8"), "untouched-server-external");
	assert.equal(
		existsSync(join(deskWs.scratchDir, "synced-manifest.json")),
		false,
	);

	// Case 2: inbox/ swapped with symlink during artifact objectStore.readObject.
	const artBytes = Buffer.from("inbox-swap-payload", "utf8");
	await publishRoomArtifact({
		store,
		objectStore: baseObjectStore,
		append: async () => {},
		deliveryId,
		name: "victim.txt",
		mediaType: "text/plain",
		bytes: artBytes,
		createdBy: memberId,
		runId: null,
		workspaceId,
		nowIso,
	});
	const inboxWs = executionWorkspace({
		id: workspaceId,
		rootPath: join(dir, "worker-inbox", workspaceId),
	});
	const swappingInboxStore: ObjectStore = {
		...baseObjectStore,
		readObject: async (key, fallback) => {
			const bytes = await baseObjectStore.readObject(key, fallback);
			rmSync(inboxWs.inboxPath, { recursive: true, force: true });
			symlinkSync(outsideDir, inboxWs.inboxPath);
			return bytes;
		},
	};
	await assert.rejects(
		pullServerWorkspace({
			store,
			objectStore: swappingInboxStore,
			workspace: committed.workspace,
			executionWs: inboxWs,
			pullDesk: false,
			pullArtifacts: "latest",
		}),
		WorkspaceUnsafeDestinationError,
	);
	assert.equal(readFileSync(victimPath, "utf8"), "untouched-server-external");
	assert.ok(ws);

	// Case 3: outbox/sub swapped with an external symlink during server outbox publication
	// must be rejected before reading or deleting the external file.
	const outboxWs = executionWorkspace({
		id: workspaceId,
		rootPath: join(dir, "worker-outbox", workspaceId),
	});
	mkdirSync(join(outboxWs.outboxPath, "sub"), { recursive: true });
	writeFileSync(join(outboxWs.outboxPath, "a.txt"), "server-first");
	writeFileSync(
		join(outboxWs.outboxPath, "sub", "victim.txt"),
		"local-placeholder",
	);
	let swapped = false;
	const swappingPutStore: ObjectStore = {
		...baseObjectStore,
		putObject: async (key, bytes, mediaType) => {
			await baseObjectStore.putObject(key, bytes, mediaType);
			if (!swapped) {
				swapped = true;
				rmSync(join(outboxWs.outboxPath, "sub"), {
					recursive: true,
					force: true,
				});
				symlinkSync(outsideDir, join(outboxWs.outboxPath, "sub"));
			}
		},
	};
	await assert.rejects(
		publishOutboxAndPushServerWorkspace({
			store,
			objectStore: swappingPutStore,
			append: async () => {},
			workspace: committed.workspace,
			executionWs: outboxWs,
			agentId: memberId,
			runId: null,
			publishOutbox: true,
			pushDesk: false,
			nowIso,
		}),
		WorkspaceUnsafeDestinationError,
	);
	assert.equal(readFileSync(victimPath, "utf8"), "untouched-server-external");
	const latestArts = await store.latestRoomArtifacts(deliveryId);
	assert.equal(
		latestArts.some((art) => art.name === "sub/victim.txt"),
		false,
	);
});
