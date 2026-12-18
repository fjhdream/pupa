import { readFileSync } from "node:fs";
import {
	createDiagnosticHub,
	type DiagnosticCaptureInput,
	type DiagnosticCaptureResult,
	type DiagnosticHub,
} from "../../../../packages/contract/src/diagnostics/index.ts";
import type { TraceId } from "../../../../packages/contract/src/ids.ts";
import { contractVersion } from "../../../../packages/contract/src/version.ts";
import {
	currentTraceContext,
	type DiagnosticIdentityMode,
	diagnosticIdentityModeFromEnv,
} from "../../../runtime/diagnostics/index.ts";
import type { Logger } from "../../../runtime/log.ts";
import type { EventStream } from "../../event-stream.ts";
import type { DurableRunCoordinator } from "../runs/index.ts";
import type { WorkspaceSyncFailureRecord } from "../workspaces/index.ts";

export type ServerDiagnosticsScope = "shared-admin-only";

export type MachineFenceRecord = Readonly<{
	reason: string;
	status: number;
	traceId?: TraceId;
}>;

export type ServerDiagnosticsOptions = Readonly<{
	appVersion?: string;
	nodeId: string;
	log: Logger;
	coordinator?: DurableRunCoordinator;
	eventStream?: Pick<EventStream, "nodeId">;
	identityMode?: DiagnosticIdentityMode;
	env?: NodeJS.ProcessEnv;
	startedAtMs?: number;
}>;

export type ServerDiagnostics = Readonly<{
	scope: ServerDiagnosticsScope;
	identityMode: DiagnosticIdentityMode;
	allowsClientPull: false;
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
	const scope: ServerDiagnosticsScope = "shared-admin-only";
	const identityMode =
		options.identityMode ?? diagnosticIdentityModeFromEnv(options.env);
	const appVersion = options.appVersion ?? defaultAppVersion;
	const nodeId = options.nodeId;
	const startedAtMs = options.startedAtMs ?? Date.now();

	let totalFences = 0;
	let sessionExpiredCount = 0;
	let fencedStepsCount = 0;
	let fencedResultCount = 0;

	let failedSyncCount = 0;
	const failureReasonCounts: Record<string, number> = {};

	const hub = createDiagnosticHub({
		surface: "server",
		runtime: () => ({
			appVersion,
			contractWeb: contractVersion.web,
			contractMachine: contractVersion.machine,
			serverContract: contractVersion.web,
			os: `${process.platform}-${process.arch}`,
			engine: `node ${process.version}`,
		}),
		defaultPolicy: { identityMode },
	});

	hub.registerContributor({
		id: "server_runtime",
		priority: 90,
		collectSync: () => ({
			nodeId,
			identityMode,
			uptimeMs: Math.max(0, Math.round(Date.now() - startedAtMs)),
			memoryRssMB:
				Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
		}),
	});

	const coordinator = options.coordinator;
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
		}),
	});

	hub.registerContributor({
		id: "workspaces",
		priority: 75,
		collectSync: () => ({
			failedSyncCount,
			failureReasonCounts: { ...failureReasonCounts },
		}),
	});

	const recordMachineFence: ServerDiagnostics["recordMachineFence"] = (
		record,
	) => {
		totalFences += 1;
		if (record.reason === "session_expired") sessionExpiredCount += 1;
		else if (record.reason === "steps_fenced") fencedStepsCount += 1;
		else if (record.reason === "result_fenced") fencedResultCount += 1;
	};

	const recordWorkspaceSyncFailure: ServerDiagnostics["recordWorkspaceSyncFailure"] =
		(record) => {
			failedSyncCount += 1;
			failureReasonCounts[record.reason] =
				(failureReasonCounts[record.reason] ?? 0) + 1;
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
						...(trace.otelTraceId === undefined
							? {}
							: { otelTraceId: trace.otelTraceId }),
						...(trace.edgeRequestId === undefined
							? {}
							: { edgeRequestId: trace.edgeRequestId }),
						...input.causal,
					};
		return hub.captureSync({
			...input,
			...(causal === undefined ? {} : { causal }),
		});
	};

	return {
		scope,
		identityMode,
		allowsClientPull: false,
		hub,
		recordMachineFence,
		recordWorkspaceSyncFailure,
		captureServerFault,
	};
};
