import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type DiagnosticFault,
	findLeakedSecrets,
} from "../../../../packages/contract/src/diagnostics/index.ts";
import { ApiError } from "../../../../packages/contract/src/errors.ts";
import { newId, TraceId } from "../../../../packages/contract/src/ids.ts";
import { machinePaths } from "../../../../packages/contract/src/machine-api.ts";
import { offlinePrograms } from "../../../../packages/contract/src/programs.ts";
import {
	fenceReasonHeader,
	traceIdHeader,
	versionHeaders,
} from "../../../../packages/contract/src/version.ts";
import { runWithRequestTrace } from "../../../runtime/diagnostics/index.ts";
import { createLogger } from "../../../runtime/log.ts";
import { WorkspaceScanLimitError } from "../../../runtime/workspace.ts";
import { createMachine, setUpAdmin, startPupa } from "../../testing.ts";
import type { DurableRunCoordinator } from "../runs/index.ts";
import {
	WorkspaceBlobUnavailableError,
	WorkspaceFileChangedError,
	WorkspaceManifestConflictError,
	WorkspaceNotInitializedError,
	WorkspaceSyncAbortedError,
	WorkspaceUnsafeDestinationError,
} from "../workspaces/server-workspace.ts";
import { classifyWorkspaceSyncError } from "../workspaces/sync-errors.ts";
import { createServerDiagnostics } from "./index.ts";

const quietLog = createLogger(() => {});

const sampleFault: DiagnosticFault = {
	kind: "http",
	visibility: "ui-visible",
	faultClass: "system",
	route: "/api/deliveries",
	method: "POST",
	httpStatus: 500,
	code: "internal",
	surfaceMessage: "Server error",
	primarySlice: "http",
};

const fakeRooms = {
	activeCount: () => 3,
	recoveries: [],
	graces: [],
};

test("server_runtime contributor exposes safe process metadata and isolates throwing contributors", () => {
	const diag = createServerDiagnostics({
		mode: "local",
		appVersion: "0.1.6-test",
		nodeId: "node_test_01",
		log: quietLog,
		rooms: fakeRooms,
		startedAtMs: Date.now() - 2500,
		env: {},
	});

	diag.hub.registerContributor({
		id: "broken_slice",
		priority: 50,
		collectSync: () => {
			throw new Error("slice crashed");
		},
	});
	diag.hub.registerContributor({
		id: "healthy_slice",
		priority: 40,
		collectSync: () => ({ ok: true }),
	});

	const { redacted } = diag.captureServerFault({ fault: sampleFault });
	assert.equal(redacted.surface, "server");
	assert.equal(redacted.runtime.appVersion, "0.1.6-test");
	assert.equal(redacted.runtime.mode, "local");

	const rt = redacted.slices.server_runtime;
	assert.ok(rt !== undefined);
	assert.equal(rt.nodeId, "node_test_01");
	assert.equal(rt.mode, "local");
	assert.equal(rt.identityMode, "strict");
	assert.equal(typeof rt.uptimeMs, "number");
	assert.ok((rt.uptimeMs as number) >= 2000);
	assert.equal(typeof rt.memoryRssMB, "number");
	assert.ok((rt.memoryRssMB as number) > 0);

	assert.deepEqual(redacted.slices.healthy_slice, { ok: true });
	assert.deepEqual(redacted.contributorErrors, [
		{ id: "broken_slice", reason: "Error: slice crashed" },
	]);
});

test("serverHub redaction barrier strips secrets injected into contributors and events", () => {
	const diag = createServerDiagnostics({
		mode: "local",
		nodeId: "node_redact_01",
		log: quietLog,
		env: {},
	});

	const machineToken = `pmt_${"A".repeat(43)}`;
	const sessionToken = `pss_${"B".repeat(43)}`;
	const dbUrl = "postgres://admin:supersecretpw@db.internal:5432/pupa";
	const apiKey = "sk-ant-api03-verysecretvalue1234567890";

	diag.hub.registerContributor({
		id: "leaky_contributor",
		priority: 50,
		collectSync: () => ({
			authorization: `Bearer ${machineToken}`,
			databaseUrl: dbUrl,
			workspace: "/Users/alice/projects/pupa",
			note: `cookie pupa_session=${sessionToken} key=${apiKey}`,
			email: "alice@company.example",
		}),
	});
	diag.hub.recordEvent({
		level: "error",
		domain: "http",
		event: "db.error",
		fields: {
			dsn: dbUrl,
			header: `Authorization: Bearer ${machineToken}`,
		},
	});

	const { redacted } = diag.captureServerFault({ fault: sampleFault });
	const serialized = JSON.stringify(redacted);

	assert.deepEqual(findLeakedSecrets(serialized), []);
	assert.equal(serialized.includes(machineToken), false);
	assert.equal(serialized.includes(sessionToken), false);
	assert.equal(serialized.includes("supersecretpw"), false);
	assert.equal(serialized.includes(apiKey), false);
	assert.equal(serialized.includes("/Users/alice"), false);
	assert.equal(serialized.includes("alice@company.example"), false);
});

test("shared mode enforces multi-tenant isolation while local mode allows local room inspection", async () => {
	const shared = createServerDiagnostics({
		mode: "shared",
		nodeId: "node_shared_01",
		log: quietLog,
		rooms: fakeRooms,
		env: { PUPA_DIAG_IDENTITY_MODE: "internal-team" },
	});
	const local = createServerDiagnostics({
		mode: "local",
		nodeId: "node_local_01",
		log: quietLog,
		rooms: fakeRooms,
		env: {},
	});

	assert.equal(shared.scope, "shared-admin-only");
	assert.equal(shared.allowsClientPull, false);
	assert.equal(shared.identityMode, "internal-team");

	assert.equal(local.scope, "local-single-tenant");
	assert.equal(local.allowsClientPull, true);
	assert.equal(local.identityMode, "strict");

	const traceId = TraceId.parse("trc_diag_shared_001");
	const sharedCapture = await runWithRequestTrace(
		new Request("http://127.0.0.1/api/deliveries"),
		{ incomingTraceId: traceId, route: "/api/deliveries", method: "POST" },
		async () => shared.captureServerFault({ fault: sampleFault }),
	);
	const localCapture = local.captureServerFault({ fault: sampleFault });

	assert.equal(sharedCapture.redacted.causal.traceId, traceId);
	assert.ok(sharedCapture.redacted.causal.requestId !== undefined);
	assert.equal("local_rooms" in sharedCapture.redacted.slices, false);
	assert.deepEqual(Object.keys(sharedCapture.redacted.slices), [
		"server_runtime",
		"machine_runs",
		"workspaces",
	]);

	assert.deepEqual(localCapture.redacted.slices.local_rooms, {
		activeRooms: 3,
		pendingRecoveries: 0,
		pendingGraces: 0,
	});
});

test("machine_runs and workspaces contributors enforce local vs shared tenant isolation", async () => {
	const onlineMachineId = newId.machine();
	const offlineMachineId = newId.machine();
	const userId = newId.user();
	const fakeCoordinator = {
		machineLeaseTtlMs: 30_000,
		graceWindowMs: 120_000,
		machineView: (machine: { id: string }) => ({
			online: machine.id === onlineMachineId,
			programs: offlinePrograms(),
		}),
	} as unknown as DurableRunCoordinator;
	const fakeStore = {
		users: async () => [
			{
				id: userId,
				email: "alice@example.com",
				displayName: "Alice",
				isAdmin: true,
			},
		],
		machineStatesOf: async () => [
			{
				id: onlineMachineId,
				ownerId: userId,
				name: "Alice Secret Laptop",
				mounts: [],
				createdAt: "2026-12-01T00:00:00.000Z",
				revokedAt: null,
				connectionId: newId.machineConnection(),
				connectedAt: "2026-12-01T00:00:00.000Z",
				lastSeenAt: "2026-12-01T00:00:00.000Z",
				disconnectedAt: null,
				stoppedAt: null,
				leaseExpiresAt: null,
				contractVersion: "2.0.0",
				programs: null,
				reconnectRequestedAt: null,
			},
			{
				id: offlineMachineId,
				ownerId: userId,
				name: "Bob Private Workstation",
				mounts: [],
				createdAt: "2026-12-01T00:00:00.000Z",
				revokedAt: null,
				connectionId: null,
				connectedAt: null,
				lastSeenAt: null,
				disconnectedAt: null,
				stoppedAt: null,
				leaseExpiresAt: null,
				contractVersion: null,
				programs: null,
				reconnectRequestedAt: null,
			},
		],
	} as unknown as NonNullable<
		Parameters<typeof createServerDiagnostics>[0]["store"]
	>;

	const shared = createServerDiagnostics({
		mode: "shared",
		nodeId: "node_shared_iso",
		log: quietLog,
		coordinator: fakeCoordinator,
		store: fakeStore,
		env: {},
	});
	const local = createServerDiagnostics({
		mode: "local",
		nodeId: "node_local_iso",
		log: quietLog,
		coordinator: fakeCoordinator,
		store: fakeStore,
		env: {},
	});

	const fenceTrace = TraceId.parse("trc_fence_trace_0001");
	const syncTrace = TraceId.parse("trc_sync_trace_0002");
	const workspaceId = newId.workspace();
	const syncId = newId.workspaceSync();

	for (const diag of [shared, local]) {
		diag.recordMachineFence({
			reason: "session_expired",
			status: 409,
			traceId: fenceTrace,
		});
		diag.recordMachineFence({
			reason: "steps_fenced",
			status: 404,
			traceId: fenceTrace,
		});
		diag.recordMachineFence({
			reason: "result_fenced",
			status: 404,
			traceId: fenceTrace,
		});
		diag.recordWorkspaceSyncFailure({
			workspaceId,
			syncId,
			reason: "manifest_conflict",
			status: 409,
			traceId: syncTrace,
		});
		diag.recordWorkspaceSyncFailure({
			workspaceId,
			reason: "scan_limit",
			status: 413,
			traceId: syncTrace,
		});
		diag.recordWorkspaceSyncFailure({
			workspaceId,
			syncId,
			reason: "blob_unavailable",
			status: 503,
			traceId: syncTrace,
		});
	}

	const sharedBundle = (
		await shared.hub.capture({
			fault: sampleFault,
			causal: { traceId: TraceId.parse("trc_caller_own_0001") },
		})
	).redacted;
	assert.deepEqual(sharedBundle.slices.machine_runs, {
		leaseTtlMs: 30_000,
		graceWindowMs: 120_000,
		totalFences: 3,
		sessionExpiredCount: 1,
		fencedStepsCount: 1,
		fencedResultCount: 1,
	});
	assert.deepEqual(sharedBundle.slices.workspaces, {
		failedSyncCount: 3,
		failureReasonCounts: {
			manifest_conflict: 1,
			scan_limit: 1,
			blob_unavailable: 1,
		},
	});
	assert.equal(sharedBundle.events.length, 0);
	const sharedText = JSON.stringify(sharedBundle);
	assert.equal(sharedText.includes(workspaceId), false);
	assert.equal(sharedText.includes(syncId), false);
	assert.equal(sharedText.includes(fenceTrace), false);
	assert.equal(sharedText.includes(syncTrace), false);
	assert.equal(sharedText.includes("Alice Secret Laptop"), false);
	assert.equal(sharedText.includes("Bob Private Workstation"), false);

	const localBundle = (await local.hub.capture({ fault: sampleFault }))
		.redacted;
	const localRuns = localBundle.slices.machine_runs;
	assert.ok(localRuns !== undefined);
	assert.equal(localRuns.totalFences, 3);
	assert.equal(localRuns.sessionExpiredCount, 1);
	assert.equal(localRuns.fencedStepsCount, 1);
	assert.equal(localRuns.fencedResultCount, 1);
	assert.equal(localRuns.lastFenceReason, "result_fenced");
	assert.equal(localRuns.lastFenceStatus, 404);
	assert.equal(localRuns.lastFenceTraceId, fenceTrace);
	assert.equal(localRuns.registeredMachineCount, 2);
	assert.equal(localRuns.onlineMachineCount, 1);

	const localWs = localBundle.slices.workspaces;
	assert.ok(localWs !== undefined);
	assert.equal(localWs.failedSyncCount, 3);
	assert.deepEqual(localWs.failureReasonCounts, {
		manifest_conflict: 1,
		scan_limit: 1,
		blob_unavailable: 1,
	});
	assert.equal(localWs.lastFailureReason, "blob_unavailable");
	assert.equal(localWs.lastFailureStatus, 503);
	assert.equal(localWs.lastFailureWorkspaceId, workspaceId);
	assert.equal(localWs.lastFailureSyncId, syncId);
	assert.equal(localWs.lastFailureTraceId, syncTrace);
	assert.equal(localBundle.ringStats.totalRecorded, 6);
	assert.equal(localBundle.ringStats.collapsedByRateLimit, 4);
	assert.equal(localBundle.events.length, 2);
	assert.ok(
		localBundle.events.some(
			(e) => e.event === "machine.fenced" && e.repeatCount === 3,
		),
	);
	assert.ok(
		localBundle.events.some(
			(e) => e.event === "workspace.sync_failed" && e.repeatCount === 3,
		),
	);
	const localText = JSON.stringify(localBundle);
	assert.equal(localText.includes("Alice Secret Laptop"), false);
	assert.equal(localText.includes("Bob Private Workstation"), false);
});

test("classifyWorkspaceSyncError preserves exact HTTP status, code, and message for every sync failure", () => {
	const workspaceId = newId.workspace();
	const cases = [
		{
			error: new WorkspaceSyncAbortedError(),
			signalAborted: false,
			expected: {
				reason: "sync_superseded",
				status: 409,
				code: "invalid_request",
				message: "Workspace sync was superseded; please retry.",
				superseded: true,
			},
		},
		{
			error: new Error("aborted"),
			signalAborted: true,
			expected: {
				reason: "sync_superseded",
				status: 409,
				code: "invalid_request",
				message: "Workspace sync was superseded; please retry.",
				superseded: true,
			},
		},
		{
			error: new WorkspaceBlobUnavailableError("notes.md", "missing"),
			signalAborted: false,
			expected: {
				reason: "blob_unavailable",
				status: 503,
				code: "internal",
				message:
					'Workspace file "notes.md" could not be restored from storage.',
				superseded: false,
			},
		},
		{
			error: new WorkspaceScanLimitError({
				reason: "too-many-files",
				path: "extra.txt",
			}),
			signalAborted: false,
			expected: {
				reason: "scan_limit",
				status: 413,
				code: "invalid_request",
				superseded: false,
			},
		},
		{
			error: new WorkspaceUnsafeDestinationError("escape.txt"),
			signalAborted: false,
			expected: {
				reason: "unsafe_destination",
				status: 409,
				code: "invalid_request",
				superseded: false,
			},
		},
		{
			error: new WorkspaceNotInitializedError(workspaceId),
			signalAborted: false,
			expected: {
				reason: "not_initialized",
				status: 409,
				code: "invalid_request",
				superseded: false,
			},
		},
		{
			error: new WorkspaceFileChangedError("draft.txt"),
			signalAborted: false,
			expected: {
				reason: "file_changed",
				status: 409,
				code: "invalid_request",
				superseded: false,
			},
		},
		{
			error: new WorkspaceManifestConflictError(workspaceId, 1, 2),
			signalAborted: false,
			expected: {
				reason: "manifest_conflict",
				status: 409,
				code: "invalid_request",
				superseded: false,
			},
		},
	];

	for (const c of cases) {
		const got = classifyWorkspaceSyncError(c.error, c.signalAborted);
		assert.ok(got !== undefined);
		assert.equal(got.reason, c.expected.reason);
		assert.equal(got.status, c.expected.status);
		assert.equal(got.code, c.expected.code);
		assert.equal(got.superseded, c.expected.superseded);
		if ("message" in c.expected && c.expected.message !== undefined) {
			assert.equal(got.message, c.expected.message);
		}
	}
	assert.equal(classifyWorkspaceSyncError(new Error("boom"), false), undefined);
});

test("server machine routes emit x-pupa-fence-reason headers and record into server diagnostics", async (t) => {
	const pupa = await startPupa({
		runner: async () => ({ reply: "ok" }),
	});
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const created = await createMachine(ana.client, "Fence Test Machine");
	const authHeaders = (traceId: TraceId) => ({
		...versionHeaders("machine"),
		authorization: `Bearer ${created.token}`,
		[traceIdHeader]: traceId,
		"content-type": "application/json",
	});

	const hbTrace = newId.trace();
	const hbRes = await pupa.app.request(machinePaths.heartbeat, {
		method: "POST",
		headers: authHeaders(hbTrace),
		body: JSON.stringify({
			connectionId: newId.machineConnection(),
			register: false,
			contractVersion: "2.0.0",
			mounts: [],
			runs: [],
		}),
	});
	assert.equal(hbRes.status, 409);
	assert.equal(await hbRes.text(), "");
	assert.equal(hbRes.headers.get(fenceReasonHeader), "session_expired");
	assert.equal(hbRes.headers.get(traceIdHeader), hbTrace);

	const runId = newId.run();
	const stepsTrace = newId.trace();
	const stepsRes = await pupa.app.request(machinePaths.steps(runId), {
		method: "POST",
		headers: authHeaders(stepsTrace),
		body: JSON.stringify({
			batch: 0,
			steps: [{ kind: "note", text: "stale" }],
			epoch: 1,
		}),
	});
	assert.equal(stepsRes.status, 404);
	assert.equal(stepsRes.headers.get(fenceReasonHeader), "steps_fenced");
	assert.equal(stepsRes.headers.get(traceIdHeader), stepsTrace);
	const stepsBody = ApiError.parse(await stepsRes.json());
	assert.equal(stepsBody.error.code, "not_found");
	assert.equal(stepsBody.error.traceId, stepsTrace);

	const resultTrace = newId.trace();
	const resultRes = await pupa.app.request(machinePaths.result(runId), {
		method: "POST",
		headers: authHeaders(resultTrace),
		body: JSON.stringify({
			kind: "replied",
			reply: "stale reply",
			epoch: 1,
		}),
	});
	assert.equal(resultRes.status, 404);
	assert.equal(resultRes.headers.get(fenceReasonHeader), "result_fenced");
	assert.equal(resultRes.headers.get(traceIdHeader), resultTrace);
	const resultBody = ApiError.parse(await resultRes.json());
	assert.equal(resultBody.error.code, "not_found");
	assert.equal(resultBody.error.traceId, resultTrace);

	const snapshot = pupa.diagnostics.captureServerFault({ fault: sampleFault });
	assert.equal(snapshot.redacted.slices.machine_runs?.totalFences, 3);
	assert.equal(snapshot.redacted.slices.machine_runs?.sessionExpiredCount, 1);
	assert.equal(snapshot.redacted.slices.machine_runs?.fencedStepsCount, 1);
	assert.equal(snapshot.redacted.slices.machine_runs?.fencedResultCount, 1);
});
