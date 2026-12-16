import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type DiagnosticFault,
	findLeakedSecrets,
} from "../../../../packages/contract/src/diagnostics/index.ts";
import { ApiError } from "../../../../packages/contract/src/errors.ts";
import { newId, TraceId } from "../../../../packages/contract/src/ids.ts";
import { machinePaths } from "../../../../packages/contract/src/machine-api.ts";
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

test("server_runtime contributor exposes safe process metadata and isolates throwing contributors", () => {
	const diag = createServerDiagnostics({
		appVersion: "0.1.6-test",
		nodeId: "node_test_01",
		log: quietLog,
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

	const rt = redacted.slices.server_runtime;
	assert.ok(rt !== undefined);
	assert.equal(rt.nodeId, "node_test_01");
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

test("server diagnostics enforce multi-tenant isolation", async () => {
	const shared = createServerDiagnostics({
		nodeId: "node_shared_01",
		log: quietLog,
		env: { PUPA_DIAG_IDENTITY_MODE: "internal-team" },
	});

	assert.equal(shared.scope, "shared-admin-only");
	assert.equal(shared.allowsClientPull, false);
	assert.equal(shared.identityMode, "internal-team");

	const traceId = TraceId.parse("trc_diag_shared_001");
	const sharedCapture = await runWithRequestTrace(
		new Request("http://127.0.0.1/api/deliveries"),
		{ incomingTraceId: traceId, route: "/api/deliveries", method: "POST" },
		async () => shared.captureServerFault({ fault: sampleFault }),
	);

	assert.equal(sharedCapture.redacted.causal.traceId, traceId);
	assert.ok(sharedCapture.redacted.causal.requestId !== undefined);
	assert.deepEqual(Object.keys(sharedCapture.redacted.slices), [
		"server_runtime",
		"machine_runs",
		"workspaces",
	]);
});

test("machine_runs and workspaces contributors enforce tenant isolation", async () => {
	const fakeCoordinator = {
		machineLeaseTtlMs: 30_000,
		graceWindowMs: 120_000,
	} as unknown as DurableRunCoordinator;

	const shared = createServerDiagnostics({
		nodeId: "node_shared_iso",
		log: quietLog,
		coordinator: fakeCoordinator,
		env: {},
	});

	const fenceTrace = TraceId.parse("trc_fence_trace_0001");
	const syncTrace = TraceId.parse("trc_sync_trace_0002");
	const workspaceId = newId.workspace();
	const syncId = newId.workspaceSync();

	shared.recordMachineFence({
		reason: "session_expired",
		status: 409,
		traceId: fenceTrace,
	});
	shared.recordMachineFence({
		reason: "steps_fenced",
		status: 404,
		traceId: fenceTrace,
	});
	shared.recordMachineFence({
		reason: "result_fenced",
		status: 404,
		traceId: fenceTrace,
	});
	shared.recordWorkspaceSyncFailure({
		workspaceId,
		syncId,
		reason: "manifest_conflict",
		status: 409,
		traceId: syncTrace,
	});
	shared.recordWorkspaceSyncFailure({
		workspaceId,
		reason: "scan_limit",
		status: 413,
		traceId: syncTrace,
	});
	shared.recordWorkspaceSyncFailure({
		workspaceId,
		syncId,
		reason: "blob_unavailable",
		status: 503,
		traceId: syncTrace,
	});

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
