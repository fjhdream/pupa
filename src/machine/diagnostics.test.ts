import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	type DiagnosticFault,
	encodeClipboardMarkdownKv16KB,
	findLeakedSecrets,
	redactDiagnosticBundle,
} from "../../packages/contract/src/diagnostics/index.ts";
import { ApiError } from "../../packages/contract/src/errors.ts";
import { newId, TraceId } from "../../packages/contract/src/ids.ts";
import {
	type MachineSyncTask,
	MachineToken,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import {
	fenceReasonHeader,
	traceIdHeader,
} from "../../packages/contract/src/version.ts";
import {
	Sha256,
	type WorkspaceManifest,
} from "../../packages/contract/src/workspaces.ts";
import { createLogger } from "../runtime/log.ts";
import { executionWorkspace } from "../runtime/workspace.ts";
import {
	addAgent,
	createDelivery,
	createMachine,
	eventually,
	finishedRuns,
	listen,
	quietLog,
	readEvents,
	say,
	setUpAdmin,
	startPupa,
	tempDir,
} from "../server/testing.ts";
import { createMachineDiagnostics } from "./diagnostics.ts";
import {
	machinesOf,
	refuseOnServer,
	waitUntil,
} from "./machine-test-helpers.ts";
import { runMachine } from "./run-machine.ts";
import {
	executeSyncTask,
	pushRemoteDesk,
	WorkspaceSyncHttpError,
} from "./workspace-sync.ts";

const machineFault: DiagnosticFault = {
	kind: "machine_lease",
	visibility: "silent",
	faultClass: "system",
	code: "steps_fenced",
	httpStatus: 404,
	surfaceMessage: "Machine fence rejected stale write.",
	primarySlice: "machine_runs",
};

const workspaceFault: DiagnosticFault = {
	kind: "workspace_sync",
	visibility: "ui-visible",
	faultClass: "system",
	code: "manifest_conflict",
	httpStatus: 409,
	surfaceMessage: "Workspace sync failed.",
	primarySlice: "workspaces",
};

const sha256 = (value: string | Uint8Array): Sha256 =>
	Sha256.parse(createHash("sha256").update(value).digest("hex"));

test("runMachine sends X-Pupa-Trace-Id on machine HTTP requests and aligns echoed headers", async (t) => {
	const observed: Array<{
		pathname: string;
		sentTrace: string | null;
		echoedTrace: string | null;
		status: number;
	}> = [];
	const pupa = await startPupa({
		runner: refuseOnServer,
		limits: { disconnectGraceMs: 200 },
	});
	const server = await listen(pupa.app, async (request, env) => {
		const response = await pupa.app.fetch(request, env);
		observed.push({
			pathname: new URL(request.url).pathname,
			sentTrace: request.headers.get(traceIdHeader),
			echoedTrace: response.headers.get(traceIdHeader),
			status: response.status,
		});
		return response;
	});
	const stopping = new AbortController();
	let running: Promise<void> | undefined;
	t.after(async () => {
		stopping.abort();
		await running?.catch(() => {});
		server.close();
		await pupa.close();
	});

	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const created = await createMachine(ana.client, "Trace Laptop");
	const workspacesRoot = tempDir();
	const diagnostics = createMachineDiagnostics({
		mountCount: 0,
		workspaceRoots: [workspacesRoot],
	});

	running = runMachine({
		serverUrl: server.url,
		token: created.token,
		workspacesRoot,
		runners: {
			"claude-code": async (_input, onStep) => {
				onStep({ kind: "note", text: "working" });
				return { reply: "traced reply" };
			},
		},
		log: quietLog,
		diagnostics,
		signal: stopping.signal,
		retryDelaysMs: [5, 5],
		probe: async () => readyReport(),
		childrenDir: workspacesRoot,
	});
	running.catch(() => {});

	await eventually(async () => {
		const machine = (await machinesOf(ana.client)).find(
			(candidate) => candidate.id === created.machine.id,
		);
		return (
			machine?.online === true &&
			machine.programs["claude-code"].state === "ready"
		);
	}, "machine is online and ready");

	await addAgent(ana.client, delivery.id, "coder", {
		kind: "machine",
		machineId: created.machine.id,
		acceptsRoomCommands: true,
	});
	await say(ana.client, delivery.id, "@coder say hi");
	await readEvents(ana.client, delivery.id, finishedRuns(1));
	await eventually(
		() => observed.some((entry) => entry.pathname.endsWith("/result")),
		"result HTTP response was recorded",
	);

	const machineRequests = observed.filter((entry) =>
		entry.pathname.startsWith("/api/machine/"),
	);
	assert.ok(machineRequests.some((e) => e.pathname === machinePaths.heartbeat));
	assert.ok(machineRequests.some((e) => e.pathname === machinePaths.pull));
	assert.ok(machineRequests.some((e) => e.pathname.endsWith("/steps")));
	assert.ok(machineRequests.some((e) => e.pathname.endsWith("/result")));

	for (const req of machineRequests) {
		assert.ok(
			TraceId.safeParse(req.sentTrace).success,
			`expected valid trace header on ${req.pathname}, got ${String(req.sentTrace)}`,
		);
		assert.equal(req.echoedTrace, req.sentTrace);
	}

	const { redacted } = diagnostics.hub.captureSync({ fault: machineFault });
	assert.equal(redacted.surface, "machine");
	const slice = redacted.slices.machine_runs;
	assert.ok(slice !== undefined);
	assert.equal(slice.online, true);
	assert.ok(typeof slice.connectionId === "string");
	assert.equal(slice.lastHeartbeatStatus, 200);
	assert.equal(slice.heldRunCount, 0);
	assert.ok(TraceId.safeParse(slice.lastTraceId).success);
	assert.equal(redacted.slices.workspaces?.mountCount, 0);
});

test("409 session_expired and 404 steps_fenced/result_fenced preserve HTTP responses and record into machineDiagnostics and logs", async (t) => {
	const logs: Array<Record<string, unknown>> = [];
	const captureLog = createLogger((line) => {
		logs.push(JSON.parse(line) as Record<string, unknown>);
	});

	let expiredNextHeartbeat = false;
	let fenceNextSteps = false;
	let fenceNextResult = false;
	let sawHurryTrace: string | null = null;
	const activePulls = new Set<AbortController>();
	let holdPullReply: Promise<void> | undefined;
	let machineIdForExpiry: ReturnType<typeof newId.machine> | undefined;
	const fencedResponses: Array<{
		kind: string;
		status: number;
		body: string;
		fenceHeader: string | null;
		traceHeader: string | null;
	}> = [];

	const pupa = await startPupa({
		runner: refuseOnServer,
		limits: { disconnectGraceMs: 200 },
	});
	const server = await listen(pupa.app, async (request, env) => {
		const url = new URL(request.url);
		if (url.pathname === machinePaths.hurry) {
			sawHurryTrace = request.headers.get(traceIdHeader);
			return pupa.app.fetch(request, env);
		}
		if (url.pathname === machinePaths.pull) {
			const pullAbort = new AbortController();
			const onClientAbort = () => pullAbort.abort();
			request.signal.addEventListener("abort", onClientAbort, { once: true });
			activePulls.add(pullAbort);
			const forwarded = new Request(request.url, {
				method: request.method,
				headers: request.headers,
				body: await request.clone().text(),
				signal: pullAbort.signal,
			});
			try {
				const res = await pupa.app.fetch(forwarded, env);
				if (holdPullReply !== undefined) await holdPullReply;
				return res;
			} finally {
				activePulls.delete(pullAbort);
				request.signal.removeEventListener("abort", onClientAbort);
			}
		}
		if (url.pathname === machinePaths.heartbeat && expiredNextHeartbeat) {
			const clone = (await request.clone().json()) as { register?: boolean };
			if (clone.register !== true && machineIdForExpiry !== undefined) {
				expiredNextHeartbeat = false;
				let releasePull!: () => void;
				holdPullReply = new Promise<void>((resolve) => {
					releasePull = resolve;
				});
				try {
					const targetId = machineIdForExpiry;
					await eventually(async () => {
						for (const pull of activePulls) pull.abort();
						return !(await pupa.coordinator.isMachineOnline(targetId));
					}, "server cleared machine session on disconnect");
					const res = await pupa.app.fetch(request, env);
					const body = await res.clone().text();
					fencedResponses.push({
						kind: "heartbeat",
						status: res.status,
						body,
						fenceHeader: res.headers.get(fenceReasonHeader),
						traceHeader: res.headers.get(traceIdHeader),
					});
					return res;
				} finally {
					holdPullReply = undefined;
					releasePull();
				}
			}
		}
		if (url.pathname.endsWith("/steps") && fenceNextSteps) {
			fenceNextSteps = false;
			const forged = new Request(
				new URL(machinePaths.steps(newId.run()), request.url),
				{
					method: request.method,
					headers: request.headers,
					body: await request.clone().text(),
				},
			);
			const res = await pupa.app.fetch(forged, env);
			const body = await res.clone().text();
			fencedResponses.push({
				kind: "steps",
				status: res.status,
				body,
				fenceHeader: res.headers.get(fenceReasonHeader),
				traceHeader: res.headers.get(traceIdHeader),
			});
			return res;
		}
		if (url.pathname.endsWith("/result") && fenceNextResult) {
			fenceNextResult = false;
			const forged = new Request(
				new URL(machinePaths.result(newId.run()), request.url),
				{
					method: request.method,
					headers: request.headers,
					body: await request.clone().text(),
				},
			);
			const res = await pupa.app.fetch(forged, env);
			const body = await res.clone().text();
			fencedResponses.push({
				kind: "result",
				status: res.status,
				body,
				fenceHeader: res.headers.get(fenceReasonHeader),
				traceHeader: res.headers.get(traceIdHeader),
			});
			return res;
		}
		return pupa.app.fetch(request, env);
	});

	const stopping = new AbortController();
	let running: Promise<void> | undefined;
	t.after(async () => {
		stopping.abort();
		await running?.catch(() => {});
		server.close();
		await pupa.close();
	});

	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const created = await createMachine(ana.client, "Fenced Machine");
	machineIdForExpiry = created.machine.id;
	const workspacesRoot = tempDir();
	const diagnostics = createMachineDiagnostics({
		mountCount: 1,
		workspaceRoots: [workspacesRoot],
	});

	running = runMachine({
		serverUrl: server.url,
		token: created.token,
		workspacesRoot,
		runners: {
			"claude-code": async (_input, onStep) => {
				onStep({ kind: "note", text: "fenced step" });
				return { reply: "fenced result" };
			},
		},
		log: captureLog,
		diagnostics,
		signal: stopping.signal,
		retryDelaysMs: [5, 5],
		probe: async () => readyReport(),
		childrenDir: workspacesRoot,
	});
	running.catch(() => {});

	await eventually(async () => {
		const machine = (await machinesOf(ana.client)).find(
			(candidate) => candidate.id === created.machine.id,
		);
		return (
			machine?.online === true &&
			machine.programs["claude-code"].state === "ready"
		);
	}, "fenced machine is online and ready");

	fenceNextSteps = true;
	fenceNextResult = true;
	await addAgent(ana.client, delivery.id, "worker", {
		kind: "machine",
		machineId: created.machine.id,
		acceptsRoomCommands: true,
	});
	await say(ana.client, delivery.id, "@worker do work");

	await eventually(
		() =>
			fencedResponses.some((r) => r.kind === "steps") &&
			fencedResponses.some((r) => r.kind === "result") &&
			logs.some(
				(e) =>
					e.event === "machine.post_not_awaited" &&
					e.fenceReason === "result_fenced",
			),
		"steps and result fence responses were logged",
	);

	expiredNextHeartbeat = true;
	await waitUntil(
		() =>
			fencedResponses.some((r) => r.kind === "heartbeat") &&
			logs.some((e) => e.event === "machine.session_expired") &&
			logs.some((e) => e.event === "machine.reconnecting"),
		"session_expired heartbeat and reconnect were logged",
		10_000,
	);

	const hbResp = fencedResponses.find((r) => r.kind === "heartbeat");
	assert.ok(hbResp !== undefined);
	assert.equal(hbResp.status, 409);
	assert.equal(hbResp.body, "");
	assert.equal(hbResp.fenceHeader, "session_expired");
	assert.ok(TraceId.safeParse(hbResp.traceHeader).success);

	const stepsResp = fencedResponses.find((r) => r.kind === "steps");
	assert.ok(stepsResp !== undefined);
	assert.equal(stepsResp.status, 404);
	assert.equal(stepsResp.fenceHeader, "steps_fenced");
	assert.equal(
		ApiError.parse(JSON.parse(stepsResp.body)).error.code,
		"not_found",
	);

	const resultResp = fencedResponses.find((r) => r.kind === "result");
	assert.ok(resultResp !== undefined);
	assert.equal(resultResp.status, 404);
	assert.equal(resultResp.fenceHeader, "result_fenced");
	assert.equal(
		ApiError.parse(JSON.parse(resultResp.body)).error.code,
		"not_found",
	);

	const expiredLog = logs.find((e) => e.event === "machine.session_expired");
	assert.ok(expiredLog !== undefined);
	assert.equal(expiredLog.fenceReason, "session_expired");
	assert.equal(expiredLog.traceId, hbResp.traceHeader);

	const stepsLog = logs.find(
		(e) =>
			e.event === "machine.post_not_awaited" &&
			e.fenceReason === "steps_fenced",
	);
	assert.ok(stepsLog !== undefined);
	assert.equal(stepsLog.traceId, stepsResp.traceHeader);

	const resultLog = logs.find(
		(e) =>
			e.event === "machine.post_not_awaited" &&
			e.fenceReason === "result_fenced",
	);
	assert.ok(resultLog !== undefined);
	assert.equal(resultLog.traceId, resultResp.traceHeader);

	const snapshot = diagnostics.hub.captureSync({ fault: machineFault });
	const runsSlice = snapshot.redacted.slices.machine_runs;
	assert.ok(runsSlice !== undefined);
	assert.ok((runsSlice.sessionExpiredCount as number) >= 1);
	assert.ok((runsSlice.fencedStepsCount as number) >= 1);
	assert.ok((runsSlice.fencedResultCount as number) >= 1);
	assert.ok((runsSlice.reconnectCount as number) >= 1);
	assert.equal(runsSlice.lastFenceReason, "session_expired");
	assert.ok(TraceId.safeParse(runsSlice.lastTraceId).success);

	if (sawHurryTrace !== null) {
		assert.ok(TraceId.safeParse(sawHurryTrace).success);
	}
});

test("workspace sync failures populate workspaces slice and WorkspaceSyncHttpError.traceId without leaking tokens or host paths", async () => {
	const root = tempDir();
	const token = MachineToken.parse(`pmt_${"Z".repeat(43)}`);
	const serverUrl = "http://127.0.0.1:49999";
	const workspaceId = newId.workspace();
	const deliveryId = newId.delivery();
	const diagnostics = createMachineDiagnostics({
		mountCount: 2,
		workspaceRoots: [root],
	});

	const deskDir = join(root, workspaceId);
	mkdirSync(deskDir, { recursive: true });
	writeFileSync(join(deskDir, "plan.md"), "updated content");
	const sentConflictTrace = newId.trace();
	const echoedConflictTrace = TraceId.parse("trc_server_conflict_1");
	const executionWs = executionWorkspace({
		id: workspaceId,
		rootPath: deskDir,
		redactRoots: [root],
	});
	const seenSyncHeaders: Array<string | null> = [];

	await assert.rejects(
		() =>
			pushRemoteDesk({
				serverUrl,
				token,
				workspaceId,
				executionWs,
				traceId: sentConflictTrace,
				fetch: async (input, init) => {
					const headers = new Headers(init?.headers);
					seenSyncHeaders.push(headers.get(traceIdHeader));
					const url = new URL(String(input));
					if (
						(init?.method ?? "GET") === "GET" &&
						url.pathname === machinePaths.workspaceManifest(workspaceId)
					) {
						return Response.json(
							{
								workspaceId,
								revision: 0,
								files: [],
								updatedAt: "2026-12-10T00:00:00.000Z",
							} satisfies WorkspaceManifest,
							{ headers: { [traceIdHeader]: sentConflictTrace } },
						);
					}
					if (init?.method === "PUT") {
						return Response.json(
							{ sha256: sha256("updated content"), bytes: 15 },
							{ headers: { [traceIdHeader]: sentConflictTrace } },
						);
					}
					if (
						init?.method === "POST" &&
						url.pathname === machinePaths.commitWorkspaceManifest(workspaceId)
					) {
						return Response.json(
							{
								error: {
									code: "invalid_request",
									message: "Workspace manifest conflict",
									traceId: echoedConflictTrace,
								},
							},
							{
								status: 409,
								headers: { [traceIdHeader]: echoedConflictTrace },
							},
						);
					}
					return new Response(null, { status: 404 });
				},
			}),
		(error: unknown) => {
			assert.ok(error instanceof WorkspaceSyncHttpError);
			assert.equal(error.status, 409);
			assert.equal(error.traceId, echoedConflictTrace);
			return true;
		},
	);
	assert.ok(seenSyncHeaders.length >= 3);
	for (const h of seenSyncHeaders) {
		assert.equal(h, sentConflictTrace);
	}

	const runSyncFailure = async (
		syncId: ReturnType<typeof newId.workspaceSync>,
		traceId: TraceId,
		direction: MachineSyncTask["direction"],
		mockFetch: typeof fetch,
		targetWorkspaceId = workspaceId,
	) =>
		executeSyncTask({
			serverUrl,
			token,
			task: {
				syncId,
				workspaceId: targetWorkspaceId,
				deliveryId,
				backing: { kind: "remote-desk" },
				direction,
				remoteRevision: 0,
				artifacts: [],
			},
			workspacesRoot: root,
			mounts: [],
			traceId,
			diagnostics,
			fetch: mockFetch,
		});

	const sync409 = newId.workspaceSync();
	const trace409 = TraceId.parse("trc_sync_conflict_409");
	const res409 = await runSyncFailure(
		sync409,
		trace409,
		"push",
		async (input, init) => {
			const url = new URL(String(input));
			if (
				(init?.method ?? "GET") === "GET" &&
				url.pathname === machinePaths.workspaceManifest(workspaceId)
			) {
				return Response.json({
					workspaceId,
					revision: 0,
					files: [],
					updatedAt: "2026-12-10T00:00:00.000Z",
				} satisfies WorkspaceManifest);
			}
			if (init?.method === "PUT") {
				return Response.json({ sha256: sha256("updated content"), bytes: 15 });
			}
			if (url.pathname === machinePaths.commitWorkspaceManifest(workspaceId)) {
				return new Response(null, {
					status: 409,
					headers: { [traceIdHeader]: trace409 },
				});
			}
			return new Response(null, { status: 204 });
		},
	);
	assert.equal(res409.ok, false);
	let snap = diagnostics.hub.captureSync({ fault: workspaceFault }).redacted;
	assert.equal(snap.slices.workspaces?.mountCount, 2);
	assert.equal(snap.slices.workspaces?.lastSyncId, sync409);
	assert.equal(snap.slices.workspaces?.lastWorkspaceId, workspaceId);
	assert.equal(snap.slices.workspaces?.lastSyncStatus, "failed");
	assert.equal(snap.slices.workspaces?.lastSyncError, "manifest_conflict");
	assert.equal(snap.slices.workspaces?.lastSyncTraceId, trace409);
	assert.equal(snap.slices.workspaces?.failedSyncCount, 1);

	const sync413 = newId.workspaceSync();
	const trace413 = TraceId.parse("trc_sync_scanlim_413");
	const res413 = await runSyncFailure(
		sync413,
		trace413,
		"push",
		async (input, init) => {
			const url = new URL(String(input));
			if (
				(init?.method ?? "GET") === "GET" &&
				url.pathname === machinePaths.workspaceManifest(workspaceId)
			) {
				return Response.json({
					workspaceId,
					revision: 0,
					files: [],
					updatedAt: "2026-12-10T00:00:00.000Z",
				} satisfies WorkspaceManifest);
			}
			if (init?.method === "PUT") {
				return new Response(null, {
					status: 413,
					headers: { [traceIdHeader]: trace413 },
				});
			}
			return new Response(null, { status: 204 });
		},
	);
	assert.equal(res413.ok, false);
	snap = diagnostics.hub.captureSync({ fault: workspaceFault }).redacted;
	assert.equal(snap.slices.workspaces?.lastSyncId, sync413);
	assert.equal(snap.slices.workspaces?.lastSyncError, "scan_limit");
	assert.equal(snap.slices.workspaces?.lastSyncTraceId, trace413);
	assert.equal(snap.slices.workspaces?.failedSyncCount, 2);

	const sync503 = newId.workspaceSync();
	const trace503 = TraceId.parse("trc_sync_blobunav_503");
	const missingBlobSha = sha256("missing-remote-blob");
	const res503 = await runSyncFailure(
		sync503,
		trace503,
		"pull",
		async (input, init) => {
			const url = new URL(String(input));
			if (
				(init?.method ?? "GET") === "GET" &&
				url.pathname === machinePaths.workspaceManifest(workspaceId)
			) {
				return Response.json({
					workspaceId,
					revision: 1,
					files: [
						{
							path: "remote.txt",
							bytes: 19,
							sha256: missingBlobSha,
							mediaType: "text/plain",
						},
					],
					updatedAt: "2026-12-10T00:00:00.000Z",
				} satisfies WorkspaceManifest);
			}
			if (
				url.pathname ===
				machinePaths.downloadWorkspaceBlob(workspaceId, missingBlobSha)
			) {
				return new Response(null, {
					status: 503,
					headers: { [traceIdHeader]: trace503 },
				});
			}
			return new Response(null, { status: 204 });
		},
	);
	assert.equal(res503.ok, false);
	snap = diagnostics.hub.captureSync({ fault: workspaceFault }).redacted;
	assert.equal(snap.slices.workspaces?.lastSyncId, sync503);
	assert.equal(snap.slices.workspaces?.lastSyncError, "blob_unavailable");
	assert.equal(snap.slices.workspaces?.lastSyncTraceId, trace503);
	assert.equal(snap.slices.workspaces?.failedSyncCount, 3);

	const escapedWsId = newId.workspace();
	const escapedDir = join(root, escapedWsId);
	const outsideTarget = join(root, "outside-secret.txt");
	writeFileSync(outsideTarget, "sensitive");
	mkdirSync(escapedDir, { recursive: true });
	symlinkSync(outsideTarget, join(escapedDir, "link.txt"));
	const syncLink = newId.workspaceSync();
	const traceLink = TraceId.parse("trc_sync_symlink_001");
	const linkBlob = "replacement";
	const linkSha = sha256(linkBlob);
	const resLink = await runSyncFailure(
		syncLink,
		traceLink,
		"pull",
		async (input, init) => {
			const url = new URL(String(input));
			if (
				(init?.method ?? "GET") === "GET" &&
				url.pathname === machinePaths.workspaceManifest(escapedWsId)
			) {
				return Response.json({
					workspaceId: escapedWsId,
					revision: 1,
					files: [
						{
							path: "link.txt",
							bytes: linkBlob.length,
							sha256: linkSha,
							mediaType: "text/plain",
						},
					],
					updatedAt: "2026-12-10T00:00:00.000Z",
				} satisfies WorkspaceManifest);
			}
			return new Response(null, { status: 204 });
		},
		escapedWsId,
	);
	assert.equal(resLink.ok, false);
	snap = diagnostics.hub.captureSync({ fault: workspaceFault }).redacted;
	assert.equal(snap.slices.workspaces?.lastSyncId, syncLink);
	assert.equal(snap.slices.workspaces?.lastWorkspaceId, escapedWsId);
	assert.equal(snap.slices.workspaces?.lastSyncError, "unsafe_destination");
	assert.equal(snap.slices.workspaces?.lastSyncTraceId, traceLink);
	assert.equal(snap.slices.workspaces?.failedSyncCount, 4);

	const jsonReport = JSON.stringify(snap);
	const textReport = encodeClipboardMarkdownKv16KB(snap);
	assert.deepEqual(findLeakedSecrets(jsonReport), []);
	assert.deepEqual(findLeakedSecrets(textReport), []);
	assert.equal(jsonReport.includes(token), false);
	assert.equal(textReport.includes(token), false);
	assert.equal(jsonReport.includes(root), false);
	assert.equal(textReport.includes(root), false);
	assert.ok(textReport.includes(traceLink));
});

test("transport diagnostics slice tracks direct/DERP transitions, pool resets, and redacts custom DERP names under strict mode", () => {
	const diagnostics = createMachineDiagnostics({ mountCount: 0 });
	diagnostics.setTransportKind("tailscale-http");

	// Initial path observation should NOT count as a path switch.
	diagnostics.recordTransportPath({
		kind: "direct",
		isCustomDerp: false,
		latencyMs: 12.5,
		probedVia: "status",
		observedAt: "2026-12-15T10:00:00.000Z",
	});

	let captured = diagnostics.hub.captureSync({ fault: machineFault });
	assert.equal(captured.raw.slices.transport?.transportKind, "tailscale-http");
	assert.equal(captured.raw.slices.transport?.pathKind, "direct");
	assert.equal(captured.raw.slices.transport?.derpRegionId, null);
	assert.equal(captured.raw.slices.transport?.derpRegionCode, null);
	assert.equal(captured.raw.slices.transport?.customDerpName, null);
	assert.equal(captured.raw.slices.transport?.isCustomDerp, false);
	assert.equal(captured.raw.slices.transport?.probedVia, "status");
	assert.equal(captured.raw.slices.transport?.latencyMs, 12.5);
	assert.equal(captured.raw.slices.transport?.pathSwitchCount, 0);
	assert.equal(captured.raw.slices.transport?.lastPathChangeAt, null);
	assert.equal(
		captured.raw.events.some((e) => e.event === "transport.path_changed"),
		false,
	);

	// Same kind & regionId should NOT increment pathSwitchCount.
	diagnostics.recordTransportPath({
		kind: "direct",
		isCustomDerp: false,
		latencyMs: 14.0,
		probedVia: "ping",
		observedAt: "2026-12-15T10:00:10.000Z",
	});
	captured = diagnostics.hub.captureSync({ fault: machineFault });
	assert.equal(captured.raw.slices.transport?.pathSwitchCount, 0);
	assert.equal(captured.raw.slices.transport?.probedVia, "ping");
	assert.equal(captured.raw.slices.transport?.latencyMs, 14.0);

	// Switch from direct to official DERP region.
	diagnostics.recordTransportPath({
		kind: "derp",
		derpRegionId: 1,
		derpRegionCode: "nyc",
		isCustomDerp: false,
		latencyMs: 68.2,
		probedVia: "ping",
		observedAt: "2026-12-15T10:00:20.000Z",
	});
	captured = diagnostics.hub.captureSync({ fault: machineFault });
	assert.equal(captured.raw.slices.transport?.pathKind, "derp");
	assert.equal(captured.raw.slices.transport?.derpRegionId, 1);
	assert.equal(captured.raw.slices.transport?.derpRegionCode, "nyc");
	assert.equal(captured.raw.slices.transport?.customDerpName, null);
	assert.equal(captured.raw.slices.transport?.isCustomDerp, false);
	assert.equal(captured.raw.slices.transport?.pathSwitchCount, 1);
	assert.equal(
		captured.raw.slices.transport?.lastPathChangeAt,
		"2026-12-15T10:00:20.000Z",
	);
	const officialStrict = redactDiagnosticBundle(captured.raw, {
		identityMode: "strict",
	});
	assert.equal(officialStrict.slices.transport?.derpRegionCode, "nyc");
	const officialSwitch = officialStrict.events.find(
		(e) =>
			e.event === "transport.path_changed" && e.fields.toDerpRegionId === 1,
	);
	assert.equal(officialSwitch?.fields.derpRegionCode, "nyc");

	// Switch from official DERP (1) to custom DERP (901).
	diagnostics.recordTransportPath({
		kind: "derp",
		derpRegionId: 901,
		derpRegionCode: "corp",
		customDerpName: "Corp Internal DERP Shanghai",
		isCustomDerp: true,
		latencyMs: 31.4,
		probedVia: "status",
		observedAt: "2026-12-15T10:00:30.000Z",
	});
	diagnostics.recordPoolReset("heartbeat_failed");

	captured = diagnostics.hub.captureSync({ fault: machineFault });
	assert.equal(captured.raw.slices.transport?.derpRegionId, 901);
	assert.equal(captured.raw.slices.transport?.derpRegionCode, null);
	assert.equal(
		captured.raw.slices.transport?.customDerpName,
		"Corp Internal DERP Shanghai",
	);
	assert.equal(captured.raw.slices.transport?.isCustomDerp, true);
	assert.equal(captured.raw.slices.transport?.pathSwitchCount, 2);
	assert.equal(captured.raw.slices.transport?.poolResetCount, 1);
	assert.equal(
		captured.raw.slices.transport?.lastPathChangeAt,
		"2026-12-15T10:00:30.000Z",
	);

	const pathEvent = captured.raw.events.find(
		(e) => e.event === "transport.path_changed",
	);
	assert.ok(pathEvent !== undefined);
	assert.equal(pathEvent.fields.toDerpRegionId, 901);
	assert.equal(pathEvent.fields.pathSwitchCount, 2);
	assert.equal(pathEvent.repeatCount, 2);

	const resetEvent = captured.raw.events.find(
		(e) => e.event === "transport.pool_reset",
	);
	assert.ok(resetEvent !== undefined);
	assert.equal(resetEvent.level, "warn");
	assert.equal(resetEvent.domain, "transport");
	assert.equal(resetEvent.fields.reason, "heartbeat_failed");
	assert.equal(resetEvent.fields.poolResetCount, 1);

	const strictRedacted = redactDiagnosticBundle(captured.raw, {
		identityMode: "strict",
	});
	assert.equal(
		strictRedacted.slices.transport?.customDerpName,
		"[REDACTED_IDENTITY]",
	);
	assert.equal(strictRedacted.slices.transport?.derpRegionId, 901);
	assert.equal(strictRedacted.slices.transport?.isCustomDerp, true);
	assert.equal(
		JSON.stringify(strictRedacted).includes("Corp Internal DERP Shanghai"),
		false,
	);
	const strictSwitchEvent = strictRedacted.events.find(
		(e) => e.event === "transport.path_changed",
	);
	assert.equal(strictSwitchEvent?.fields.customDerpName, "[REDACTED_IDENTITY]");

	const internalRedacted = redactDiagnosticBundle(captured.raw, {
		identityMode: "internal-team",
	});
	assert.equal(
		internalRedacted.slices.transport?.customDerpName,
		"Corp Internal DERP Shanghai",
	);
	const internalSecondSwitch = internalRedacted.events.find(
		(e) =>
			e.event === "transport.path_changed" && e.fields.toDerpRegionId === 901,
	);
	assert.equal(
		internalSecondSwitch?.fields.customDerpName,
		"Corp Internal DERP Shanghai",
	);
});
