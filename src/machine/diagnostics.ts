import { readFileSync } from "node:fs";
import {
	createDiagnosticHub,
	type DiagnosticHub,
	extractResponseCorrelation,
	type ResponseCorrelation,
} from "../../packages/contract/src/diagnostics/index.ts";
import {
	type MachineConnectionId,
	type RequestId,
	type RunId,
	TraceId,
	type WorkspaceId,
	type WorkspaceSyncId,
} from "../../packages/contract/src/ids.ts";
import {
	contractVersion,
	traceIdHeader,
} from "../../packages/contract/src/version.ts";
import {
	type DiagnosticIdentityMode,
	diagnosticIdentityModeFromEnv,
} from "../runtime/diagnostics/index.ts";
import type {
	TailscalePathKind,
	TailscalePathState,
} from "../runtime/tailscale/index.ts";
import type { MachineTransport } from "./transport.ts";

export type MachineFenceKind =
	| "session_expired"
	| "steps_fenced"
	| "result_fenced"
	| "other";

export type MachineDiagnosticsOptions = Readonly<{
	appVersion?: string;
	mountCount?: number;
	identityMode?: DiagnosticIdentityMode;
	env?: NodeJS.ProcessEnv;
	workspaceRoots?: readonly string[];
}>;

export type MachineDiagnostics = Readonly<{
	hub: DiagnosticHub;
	setMountCount: (count: number) => void;
	setHeldRunCount: (count: number) => void;
	setSessionState: (update: {
		connectionId?: MachineConnectionId | null;
		online?: boolean;
	}) => void;
	recordTrace: (
		traceId: TraceId,
		correlation?: Omit<ResponseCorrelation, "traceId">,
	) => void;
	recordHeartbeat: (update: {
		status: number;
		traceId?: TraceId;
		requestId?: RequestId;
		otelTraceId?: string;
		edgeRequestId?: string;
	}) => void;
	recordFence: (update: {
		kind: MachineFenceKind;
		status: number;
		reason: string;
		traceId?: TraceId;
		requestId?: RequestId;
		otelTraceId?: string;
		edgeRequestId?: string;
		runId?: RunId;
		path?: string;
	}) => void;
	recordReconnect: (update: { inMs: number; reason?: string }) => void;
	recordWorkspaceSync: (update: {
		workspaceId: WorkspaceId;
		syncId?: WorkspaceSyncId;
		status: "ok" | "failed";
		httpStatus?: number;
		errorCode?: string;
		traceId?: TraceId;
		requestId?: RequestId;
		otelTraceId?: string;
		edgeRequestId?: string;
		phase?: string;
	}) => void;
	setTransportKind: (kind: MachineTransport["kind"]) => void;
	recordTransportPath: (state: TailscalePathState) => void;
	recordPoolReset: (reason: string) => void;
}>;

const SAFE_CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

const safeCode = (raw: string | undefined): string | null =>
	raw === undefined ? null : SAFE_CODE_RE.test(raw) ? raw : "sync_failed";

const readPackageVersion = (): string => {
	try {
		const raw = readFileSync(
			new URL("../../package.json", import.meta.url),
			"utf8",
		);
		const parsed: unknown = JSON.parse(raw);
		if (
			parsed !== null &&
			typeof parsed === "object" &&
			"version" in parsed &&
			typeof parsed.version === "string" &&
			parsed.version.length > 0
		) {
			return parsed.version;
		}
	} catch {}
	return process.env.npm_package_version ?? "0.0.0";
};

const defaultAppVersion = readPackageVersion();

export const responseTraceId = (
	response: Response,
	fallback: TraceId,
): TraceId => {
	const parsed = TraceId.safeParse(response.headers.get(traceIdHeader));
	return parsed.success ? parsed.data : fallback;
};

export function responseCorrelation(
	response: Response,
	fallback: TraceId,
): ResponseCorrelation & { traceId: TraceId } {
	const corr = extractResponseCorrelation(response.headers);
	return { ...corr, traceId: corr.traceId ?? fallback };
}

export const createMachineDiagnostics = (
	options: MachineDiagnosticsOptions = {},
): MachineDiagnostics => {
	const appVersion = options.appVersion ?? defaultAppVersion;
	const identityMode =
		options.identityMode ?? diagnosticIdentityModeFromEnv(options.env);

	let connectionId: MachineConnectionId | null = null;
	let online = false;
	let heldRunCount = 0;
	let lastHeartbeatStatus: number | null = null;
	let lastFenceReason: string | null = null;
	let lastTraceId: TraceId | null = null;
	let lastRequestId: RequestId | null = null;
	let lastOtelTraceId: string | null = null;
	let lastEdgeRequestId: string | null = null;
	let reconnectCount = 0;
	let sessionExpiredCount = 0;
	let fencedStepsCount = 0;
	let fencedResultCount = 0;

	let mountCount = options.mountCount ?? 0;
	let lastSyncId: WorkspaceSyncId | null = null;
	let lastWorkspaceId: WorkspaceId | null = null;
	let lastSyncStatus: "ok" | "failed" | null = null;
	let lastSyncError: string | null = null;
	let lastSyncTraceId: TraceId | null = null;
	let lastSyncRequestId: RequestId | null = null;
	let failedSyncCount = 0;

	let transportKind: MachineTransport["kind"] = "http-pool";
	let pathKind: TailscalePathKind | null = null;
	let derpRegionId: number | null = null;
	let derpRegionCode: string | null = null;
	let customDerpName: string | null = null;
	let isCustomDerp = false;
	let probedVia: TailscalePathState["probedVia"] = "none";
	let latencyMs: number | null = null;
	let pathSwitchCount = 0;
	let poolResetCount = 0;
	let lastPathChangeAt: string | null = null;

	const hub = createDiagnosticHub({
		surface: "machine",
		runtime: () => ({
			appVersion,
			contractWeb: contractVersion.web,
			contractMachine: contractVersion.machine,
			os: `${process.platform}-${process.arch}`,
			engine: `node ${process.version}`,
		}),
		defaultPolicy: {
			identityMode,
			...(options.workspaceRoots === undefined
				? {}
				: { workspaceRoots: options.workspaceRoots }),
		},
	});

	hub.registerContributor({
		id: "machine_runs",
		priority: 90,
		collectSync: () => ({
			connectionId,
			online,
			heldRunCount,
			lastHeartbeatStatus,
			lastFenceReason,
			lastTraceId,
			lastRequestId,
			...(lastRequestId === null && lastOtelTraceId !== null
				? { lastOtelTraceId }
				: {}),
			...(lastRequestId === null && lastEdgeRequestId !== null
				? { lastEdgeRequestId }
				: {}),
			reconnectCount,
			sessionExpiredCount,
			fencedStepsCount,
			fencedResultCount,
		}),
	});

	hub.registerContributor({
		id: "transport",
		priority: 85,
		collectSync: () => ({
			transportKind,
			pathKind,
			derpRegionId,
			derpRegionCode,
			customDerpName,
			isCustomDerp,
			probedVia,
			latencyMs,
			pathSwitchCount,
			poolResetCount,
			lastPathChangeAt,
		}),
	});

	hub.registerContributor({
		id: "workspaces",
		priority: 80,
		collectSync: () => ({
			mountCount,
			lastSyncId,
			lastWorkspaceId,
			lastSyncStatus,
			lastSyncError,
			lastSyncTraceId,
			lastSyncRequestId,
			failedSyncCount,
		}),
	});

	return {
		hub,
		setMountCount(count) {
			mountCount = Math.max(0, Math.floor(count));
		},
		setHeldRunCount(count) {
			heldRunCount = Math.max(0, Math.floor(count));
		},
		setSessionState(update) {
			if (update.connectionId !== undefined) {
				connectionId = update.connectionId;
			}
			if (update.online !== undefined) {
				online = update.online;
			}
		},
		recordTrace(traceId, correlation) {
			lastTraceId = traceId;
			if (correlation?.requestId !== undefined) {
				lastRequestId = correlation.requestId;
				lastOtelTraceId = null;
				lastEdgeRequestId = null;
			} else if (correlation !== undefined) {
				lastRequestId = null;
				lastOtelTraceId = correlation.otelTraceId ?? null;
				lastEdgeRequestId = correlation.edgeRequestId ?? null;
			}
		},
		recordHeartbeat({
			status,
			traceId,
			requestId,
			otelTraceId,
			edgeRequestId,
		}) {
			lastHeartbeatStatus = status;
			if (traceId !== undefined) lastTraceId = traceId;
			if (requestId !== undefined) {
				lastRequestId = requestId;
				lastOtelTraceId = null;
				lastEdgeRequestId = null;
			} else if (otelTraceId !== undefined || edgeRequestId !== undefined) {
				lastRequestId = null;
				lastOtelTraceId = otelTraceId ?? null;
				lastEdgeRequestId = edgeRequestId ?? null;
			}
		},
		recordFence({
			kind,
			status,
			reason,
			traceId,
			requestId,
			otelTraceId,
			edgeRequestId,
			runId,
			path,
		}) {
			const cleanReason = safeCode(reason) ?? kind;
			lastFenceReason = cleanReason;
			if (traceId !== undefined) lastTraceId = traceId;
			if (requestId !== undefined) {
				lastRequestId = requestId;
				lastOtelTraceId = null;
				lastEdgeRequestId = null;
			} else if (otelTraceId !== undefined || edgeRequestId !== undefined) {
				lastRequestId = null;
				lastOtelTraceId = otelTraceId ?? null;
				lastEdgeRequestId = edgeRequestId ?? null;
			}
			const includeEdgeIds = requestId === undefined;
			if (kind === "session_expired") sessionExpiredCount += 1;
			else if (kind === "steps_fenced") fencedStepsCount += 1;
			else if (kind === "result_fenced") fencedResultCount += 1;
			hub.recordEvent({
				level: "warn",
				domain: "machine_runs",
				event:
					kind === "session_expired"
						? "machine.session_expired"
						: "machine.fenced",
				...(traceId === undefined ? {} : { traceId }),
				fields: {
					kind,
					reason: cleanReason,
					status,
					...(requestId === undefined ? {} : { requestId }),
					...(includeEdgeIds && otelTraceId !== undefined
						? { otelTraceId }
						: {}),
					...(includeEdgeIds && edgeRequestId !== undefined
						? { edgeRequestId }
						: {}),
					...(runId === undefined ? {} : { runId }),
					...(path === undefined ? {} : { path }),
				},
			});
		},
		recordReconnect({ inMs, reason }) {
			reconnectCount += 1;
			hub.recordEvent({
				level: "warn",
				domain: "machine_runs",
				event: "machine.reconnecting",
				...(lastTraceId === null ? {} : { traceId: lastTraceId }),
				fields: {
					inMs,
					reconnectCount,
					...(reason === undefined ? {} : { reason }),
				},
			});
		},
		recordWorkspaceSync({
			workspaceId,
			syncId,
			status,
			httpStatus,
			errorCode,
			traceId,
			requestId,
			otelTraceId,
			edgeRequestId,
			phase,
		}) {
			lastWorkspaceId = workspaceId;
			if (syncId !== undefined) lastSyncId = syncId;
			lastSyncStatus = status;
			if (traceId !== undefined) {
				lastSyncTraceId = traceId;
				lastTraceId = traceId;
			}
			if (requestId !== undefined) {
				lastSyncRequestId = requestId;
				lastRequestId = requestId;
				lastOtelTraceId = null;
				lastEdgeRequestId = null;
			} else if (otelTraceId !== undefined || edgeRequestId !== undefined) {
				lastRequestId = null;
				lastOtelTraceId = otelTraceId ?? null;
				lastEdgeRequestId = edgeRequestId ?? null;
			}
			const includeEdgeIds = requestId === undefined;
			if (status === "ok") {
				lastSyncError = null;
				hub.recordEvent({
					level: "info",
					domain: "workspaces",
					event: "machine.workspace_synced",
					...(traceId === undefined ? {} : { traceId }),
					fields: {
						workspaceId,
						...(syncId === undefined ? {} : { syncId }),
						...(requestId === undefined ? {} : { requestId }),
						...(includeEdgeIds && otelTraceId !== undefined
							? { otelTraceId }
							: {}),
						...(includeEdgeIds && edgeRequestId !== undefined
							? { edgeRequestId }
							: {}),
						...(phase === undefined ? {} : { phase }),
					},
				});
			} else {
				const cleanError = safeCode(errorCode) ?? "sync_failed";
				lastSyncError = cleanError;
				failedSyncCount += 1;
				hub.recordEvent({
					level: "error",
					domain: "workspaces",
					event: "machine.workspace_sync_failed",
					...(traceId === undefined ? {} : { traceId }),
					fields: {
						workspaceId,
						...(syncId === undefined ? {} : { syncId }),
						...(requestId === undefined ? {} : { requestId }),
						...(includeEdgeIds && otelTraceId !== undefined
							? { otelTraceId }
							: {}),
						...(includeEdgeIds && edgeRequestId !== undefined
							? { edgeRequestId }
							: {}),
						...(phase === undefined ? {} : { phase }),
						...(httpStatus === undefined ? {} : { httpStatus }),
						errorCode: cleanError,
					},
				});
			}
		},
		setTransportKind(kind) {
			transportKind = kind;
		},
		recordTransportPath(state) {
			const previousKind = pathKind;
			const previousRegionId = derpRegionId;
			const nextRegionId = state.derpRegionId ?? null;
			const nextIsCustomDerp = state.isCustomDerp;
			const nextDerpRegionCode = nextIsCustomDerp
				? null
				: (state.derpRegionCode ?? null);
			const nextCustomDerpName = nextIsCustomDerp
				? (state.customDerpName ?? null)
				: null;
			const nextLatencyMs = state.latencyMs ?? null;

			const changed =
				previousKind !== null &&
				(previousKind !== state.kind || previousRegionId !== nextRegionId);

			pathKind = state.kind;
			derpRegionId = nextRegionId;
			derpRegionCode = nextDerpRegionCode;
			customDerpName = nextCustomDerpName;
			isCustomDerp = nextIsCustomDerp;
			probedVia = state.probedVia;
			latencyMs = nextLatencyMs;

			if (changed) {
				pathSwitchCount += 1;
				lastPathChangeAt = state.observedAt;
				hub.recordEvent({
					level: "info",
					domain: "transport",
					event: "transport.path_changed",
					...(lastTraceId === null ? {} : { traceId: lastTraceId }),
					fields: {
						fromPathKind: previousKind,
						toPathKind: state.kind,
						...(previousRegionId === null
							? {}
							: { fromDerpRegionId: previousRegionId }),
						...(nextRegionId === null ? {} : { toDerpRegionId: nextRegionId }),
						...(nextDerpRegionCode === null
							? {}
							: { derpRegionCode: nextDerpRegionCode }),
						...(nextCustomDerpName === null
							? {}
							: { customDerpName: nextCustomDerpName }),
						isCustomDerp: nextIsCustomDerp,
						probedVia: state.probedVia,
						...(nextLatencyMs === null ? {} : { latencyMs: nextLatencyMs }),
						pathSwitchCount,
					},
				});
			}
		},
		recordPoolReset(reason) {
			poolResetCount += 1;
			const cleanReason = safeCode(reason) ?? "pool_reset";
			hub.recordEvent({
				level: "warn",
				domain: "transport",
				event: "transport.pool_reset",
				...(lastTraceId === null ? {} : { traceId: lastTraceId }),
				fields: {
					reason: cleanReason,
					poolResetCount,
					transportKind,
				},
			});
		},
	};
};
