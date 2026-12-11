import { readFileSync } from "node:fs";
import {
	createDiagnosticHub,
	type DiagnosticCaptureInput,
	type DiagnosticCaptureResult,
	type DiagnosticHub,
} from "../../../../packages/contract/src/diagnostics/index.ts";
import { contractVersion } from "../../../../packages/contract/src/version.ts";
import {
	currentTraceContext,
	type DiagnosticIdentityMode,
	diagnosticIdentityModeFromEnv,
} from "../../../runtime/diagnostics/index.ts";
import type { Logger } from "../../../runtime/log.ts";
import type { EventStream } from "../../event-stream.ts";
import type { Rooms } from "../rooms/index.ts";
import type { DurableRunCoordinator } from "../runs/index.ts";

export type ServerDiagnosticsScope =
	| "local-single-tenant"
	| "shared-admin-only";

export type ServerDiagnosticsOptions = Readonly<{
	mode: "local" | "shared";
	appVersion?: string;
	nodeId: string;
	log: Logger;
	rooms?: Pick<Rooms, "activeCount" | "recoveries" | "graces">;
	coordinator?: DurableRunCoordinator;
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
		captureServerFault,
	};
};
