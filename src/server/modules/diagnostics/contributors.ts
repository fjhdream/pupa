import { readFileSync } from "node:fs";
import {
	createDiagnosticHub,
	type DiagnosticCaptureInput,
	type DiagnosticCaptureResult,
	type DiagnosticHub,
} from "../../../../packages/contract/src/diagnostics/index.ts";
import type {
	TraceId,
	WorkspaceId,
	WorkspaceSyncId,
} from "../../../../packages/contract/src/ids.ts";
import { contractVersion } from "../../../../packages/contract/src/version.ts";
import {
	currentTraceContext,
	type DiagnosticIdentityMode,
	diagnosticIdentityModeFromEnv,
} from "../../../runtime/diagnostics/index.ts";
import type { Logger } from "../../../runtime/log.ts";
import type { EventStream } from "../../event-stream.ts";
import type { Store } from "../../store.ts";
import type { Rooms } from "../rooms/index.ts";
import type { DurableRunCoordinator } from "../runs/index.ts";
import type {
	WorkspaceSyncErrorReason,
	WorkspaceSyncFailureRecord,
} from "../workspaces/index.ts";

export type ServerDiagnosticsScope =
	| "local-single-tenant"
	| "shared-admin-only";

export type MachineFenceRecord = Readonly<{
	reason: string;
	status: number;
	traceId?: TraceId;
}>;

export type ServerDiagnosticsOptions = Readonly<{
	mode: "local" | "shared";
	appVersion?: string;
	nodeId: string;
	log: Logger;
	rooms?: Pick<Rooms, "activeCount" | "recoveries" | "graces">;
	coordinator?: DurableRunCoordinator;
	store?: Pick<Store, "users" | "machineStatesOf">;
	eventStream?: Pick<EventStream, "nodeId">;
	identityMode?: DiagnosticIdentityMode;
	env?: NodeJS.ProcessEnv;
	startedAtMs?: number;
}>;

export type ServerDiagnostics = Readonly<{
	mode: "local" | "shared";
	scope: ServerDiagnosticsScope;
	identityMode: DiagnosticIdentityMode;
	allowsClientPull: boolean;
	hub: DiagnosticHub;
	recordMachineFence: (record: MachineFenceRecord) => void;
	recordWorkspaceSyncFailure: (record: WorkspaceSyncFailureRecord) => void;
	captureServerFault: (
		input: Omit<DiagnosticCaptureInput, "includeAsync" | "asyncTimeoutMs">,
	) => DiagnosticCaptureResult;
}>;

const readPackageVersion = (): string => {
	try {
		const raw = readFileSync(
			new URL("../../../../package.json", import.meta.url),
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

export const createServerDiagnostics = (
	options: ServerDiagnosticsOptions,
): ServerDiagnostics => {
	const mode = options.mode;
	const scope: ServerDiagnosticsScope =
		mode === "local" ? "local-single-tenant" : "shared-admin-only";
	const allowsClientPull = mode === "local";
	const identityMode =
		options.identityMode ?? diagnosticIdentityModeFromEnv(options.env);
	const appVersion = options.appVersion ?? defaultAppVersion;
	const nodeId = options.nodeId;
	const startedAtMs = options.startedAtMs ?? Date.now();

	let totalFences = 0;
	let sessionExpiredCount = 0;
	let fencedStepsCount = 0;
	let fencedResultCount = 0;
	let lastFenceReason: string | undefined;
	let lastFenceStatus: number | undefined;
	let lastFenceTraceId: TraceId | undefined;
	let lastFenceAt: string | undefined;

	let failedSyncCount = 0;
	const failureReasonCounts: Record<string, number> = {};
	let lastFailureReason: WorkspaceSyncErrorReason | undefined;
	let lastFailureStatus: number | undefined;
	let lastFailureWorkspaceId: WorkspaceId | undefined;
	let lastFailureSyncId: WorkspaceSyncId | undefined;
	let lastFailureTraceId: TraceId | undefined;
	let lastFailureAt: string | undefined;

	const hub = createDiagnosticHub({
		surface: "server",
		runtime: () => ({
			appVersion,
			contractWeb: contractVersion.web,
			contractMachine: contractVersion.machine,
			serverContract: contractVersion.web,
			os: `${process.platform}-${process.arch}`,
			engine: `node ${process.version}`,
			mode,
		}),
		defaultPolicy: { identityMode },
	});

	hub.registerContributor({
		id: "server_runtime",
		priority: 90,
		collectSync: () => ({
			nodeId,
			mode,
			identityMode,
			uptimeMs: Math.max(0, Math.round(Date.now() - startedAtMs)),
			memoryRssMB:
				Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
		}),
	});

	const coordinator = options.coordinator;
	const localStore = mode === "local" ? options.store : undefined;
	hub.registerContributor<Record<string, unknown>>({
		id: "machine_runs",
		priority: 80,
		collectSync: () => ({
			...(coordinator === undefined
				? {}
				: {
						leaseTtlMs: coordinator.machineLeaseTtlMs,
						graceWindowMs: coordinator.graceWindowMs,
					}),
			totalFences,
			sessionExpiredCount,
			fencedStepsCount,
			fencedResultCount,
			...(mode === "local"
				? {
						...(lastFenceReason === undefined ? {} : { lastFenceReason }),
						...(lastFenceStatus === undefined ? {} : { lastFenceStatus }),
						...(lastFenceTraceId === undefined ? {} : { lastFenceTraceId }),
						...(lastFenceAt === undefined ? {} : { lastFenceAt }),
					}
				: {}),
		}),
		...(localStore !== undefined && coordinator !== undefined
			? {
					collectAsync: async () => {
						const users = await localStore.users();
						let registeredMachineCount = 0;
						let onlineMachineCount = 0;
						for (const user of users) {
							const machines = await localStore.machineStatesOf(user.id);
							registeredMachineCount += machines.length;
							for (const machine of machines) {
								if (coordinator.machineView(machine).online) {
									onlineMachineCount += 1;
								}
							}
						}
						return { registeredMachineCount, onlineMachineCount };
					},
				}
			: {}),
	});

	hub.registerContributor({
		id: "workspaces",
		priority: 75,
		collectSync: () => ({
			failedSyncCount,
			failureReasonCounts: { ...failureReasonCounts },
			...(mode === "local"
				? {
						...(lastFailureReason === undefined ? {} : { lastFailureReason }),
						...(lastFailureStatus === undefined ? {} : { lastFailureStatus }),
						...(lastFailureWorkspaceId === undefined
							? {}
							: { lastFailureWorkspaceId }),
						...(lastFailureSyncId === undefined ? {} : { lastFailureSyncId }),
						...(lastFailureTraceId === undefined ? {} : { lastFailureTraceId }),
						...(lastFailureAt === undefined ? {} : { lastFailureAt }),
					}
				: {}),
		}),
	});

	if (mode === "local" && options.rooms !== undefined) {
		const localRooms = options.rooms;
		hub.registerContributor({
			id: "local_rooms",
			priority: 70,
			collectSync: () => ({
				activeRooms: localRooms.activeCount(),
				pendingRecoveries: localRooms.recoveries.length,
				pendingGraces: localRooms.graces.length,
			}),
		});
	}

	const recordMachineFence: ServerDiagnostics["recordMachineFence"] = (
		record,
	) => {
		totalFences += 1;
		if (record.reason === "session_expired") sessionExpiredCount += 1;
		else if (record.reason === "steps_fenced") fencedStepsCount += 1;
		else if (record.reason === "result_fenced") fencedResultCount += 1;

		if (mode === "local") {
			const traceId = record.traceId ?? currentTraceContext()?.traceId;
			lastFenceReason = record.reason;
			lastFenceStatus = record.status;
			lastFenceTraceId = traceId;
			lastFenceAt = new Date().toISOString();
			hub.recordEvent({
				level: "warn",
				domain: "machine_runs",
				event: "machine.fenced",
				...(traceId === undefined ? {} : { traceId }),
				fields: { reason: record.reason, status: record.status },
			});
		}
	};

	const recordWorkspaceSyncFailure: ServerDiagnostics["recordWorkspaceSyncFailure"] =
		(record) => {
			failedSyncCount += 1;
			failureReasonCounts[record.reason] =
				(failureReasonCounts[record.reason] ?? 0) + 1;

			if (mode === "local") {
				const traceId = record.traceId ?? currentTraceContext()?.traceId;
				lastFailureReason = record.reason;
				lastFailureStatus = record.status;
				lastFailureWorkspaceId = record.workspaceId;
				lastFailureSyncId = record.syncId;
				lastFailureTraceId = traceId;
				lastFailureAt = new Date().toISOString();
				hub.recordEvent({
					level: "warn",
					domain: "workspaces",
					event: "workspace.sync_failed",
					...(traceId === undefined ? {} : { traceId }),
					fields: {
						workspaceId: record.workspaceId,
						...(record.syncId === undefined ? {} : { syncId: record.syncId }),
						reason: record.reason,
						status: record.status,
					},
				});
			}
		};

	const captureServerFault: ServerDiagnostics["captureServerFault"] = (
		input,
	) => {
		const trace = currentTraceContext();
		const causal =
			trace === undefined
				? input.causal
				: {
						traceId: trace.traceId,
						requestId: trace.requestId,
						...input.causal,
					};
		return hub.captureSync({
			...input,
			...(causal === undefined ? {} : { causal }),
		});
	};

	return {
		mode,
		scope,
		identityMode,
		allowsClientPull,
		hub,
		recordMachineFence,
		recordWorkspaceSyncFailure,
		captureServerFault,
	};
};
