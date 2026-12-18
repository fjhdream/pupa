import type {
	DeliveryId,
	MachineConnectionId,
	MachineId,
	RequestId,
	RunId,
	TraceId,
	WorkspaceId,
} from "../ids.ts";
import type { Skew } from "../version.ts";

export { RequestId, TraceId } from "../ids.ts";
export {
	fenceReasonHeader,
	railwayRequestIdHeader,
	railwayTraceIdHeader,
	requestIdHeader,
	traceIdHeader,
	traceIdQuery,
} from "../version.ts";

export type CausalContext = Readonly<{
	traceId: TraceId;
	requestId?: RequestId;
	otelTraceId?: string;
	edgeRequestId?: string;
	parentTraceId?: TraceId;
	deliveryId?: DeliveryId;
	runId?: RunId;
	machineId?: MachineId;
	connectionId?: MachineConnectionId;
	workspaceId?: WorkspaceId;
	syncId?: string;
	leaseEpoch?: number;
	lastSeq?: number;
}>;

export type FaultVisibility = "ui-visible" | "silent" | "manual-capture";
export type FaultClass = "system" | "expected-validation";

export type DiagnosticFault =
	| {
			kind: "http";
			visibility: FaultVisibility;
			faultClass: FaultClass;
			route: string;
			method: string;
			httpStatus?: number;
			code: string;
			uiMessageShown?: string;
			surfaceMessage: string;
			primarySlice: "http" | "workspaces" | "images";
			error?: unknown;
	  }
	| {
			kind: "sse";
			visibility: FaultVisibility;
			faultClass: "system";
			code:
				| "malformed_frame"
				| "unrecognized_frame"
				| "reconnect_stalled"
				| "server_aborted";
			lastSeq: number;
			uiMessageShown?: string;
			surfaceMessage: string;
			primarySlice: "sse";
			error?: unknown;
	  }
	| {
			kind: "machine_lease";
			visibility: FaultVisibility;
			faultClass: "system";
			code:
				| "steps_fenced"
				| "heartbeat_expired"
				| "grace_elapsed"
				| "machine_replaced"
				| "program_not_ready";
			httpStatus?: number;
			uiMessageShown?: string;
			surfaceMessage: string;
			primarySlice: "machine_runs";
			error?: unknown;
	  }
	| {
			kind: "workspace_sync";
			visibility: FaultVisibility;
			faultClass: FaultClass;
			code: string;
			httpStatus?: number;
			uiMessageShown?: string;
			surfaceMessage: string;
			primarySlice: "workspaces";
			error?: unknown;
	  }
	| {
			kind: "render_crash";
			visibility: "ui-visible" | "silent";
			faultClass: "system";
			code: "react_error_boundary" | "window_error" | "unhandled_rejection";
			componentStack?: string;
			uiMessageShown?: string;
			surfaceMessage: string;
			primarySlice: "ui_render";
			error?: unknown;
	  }
	| {
			kind: "desktop_boot_sandbox";
			visibility: FaultVisibility;
			faultClass: "system";
			code:
				| "shell_env_failed"
				| "database_in_use"
				| "render_process_gone"
				| "did_fail_load"
				| "clipboard_denied"
				| "boot_failed";
			uiMessageShown?: string;
			surfaceMessage: string;
			primarySlice: "desktop";
			error?: unknown;
	  }
	| {
			kind: "domain";
			domain: string;
			visibility: FaultVisibility;
			faultClass: FaultClass;
			code: string;
			uiMessageShown?: string;
			surfaceMessage: string;
			primarySlice: string;
			error?: unknown;
	  };

export type DiagnosticEventLevel = "info" | "warn" | "error";

export type DiagnosticEventRecord = Readonly<{
	at: string;
	monoMs: number;
	level: DiagnosticEventLevel;
	domain: string;
	event: string;
	traceId?: TraceId;
	repeatCount?: number;
	fields: Readonly<Record<string, unknown>>;
}>;

export type DiagnosticEventInput = Readonly<{
	level: DiagnosticEventLevel;
	domain: string;
	event: string;
	traceId?: TraceId;
	fields?: Readonly<Record<string, unknown>>;
	at?: string;
	monoMs?: number;
}>;

export type DiagnosticRingStats = Readonly<{
	alertCapacity: number;
	routineCapacity: number;
	totalRecorded: number;
	droppedByOverflow: number;
	collapsedByRateLimit: number;
}>;

export type DiagnosticCollectContext = Readonly<{
	fault: DiagnosticFault;
}>;

export type DiagnosticContributor<
	TSlice extends Record<string, unknown> = Record<string, unknown>,
> = Readonly<{
	id: string;
	priority: number;
	collectSync?: () => TSlice | undefined;
	collectAsync?: (
		signal: AbortSignal,
		context?: DiagnosticCollectContext,
	) => Promise<TSlice | undefined>;
	timeoutMs?: number;
}>;

declare const RedactedBrand: unique symbol;
export type Redacted<T> = Readonly<T> & {
	readonly [RedactedBrand]: "pupa.redacted.v1";
};

export type RedactionPolicy = Readonly<{
	identityMode: "strict" | "internal-team";
	extraLiteralSecrets?: readonly string[];
	workspaceRoots?: readonly string[];
	maxDepth?: number;
	maxNodes?: number;
	maxStringChars?: number;
}>;

export type DiagnosticSurface =
	| "web"
	| "desktop"
	| "machine"
	| "server"
	| "cli";

export type DiagnosticRuntime = Readonly<{
	appVersion: string;
	contractWeb: string;
	contractMachine: string;
	serverContract?: string;
	contractSkew?: Skew;
	os: string;
	engine: string;
}>;

export type DiagnosticContributorError = Readonly<{
	id: string;
	reason: string;
}>;

export type DiagnosticBundle = Readonly<{
	schemaVersion: "1.0";
	generatedAt: string;
	redactionVersion: "pupa.redacted.v1";
	surface: DiagnosticSurface;
	runtime: DiagnosticRuntime;
	causal: CausalContext;
	fault: DiagnosticFault;
	slices: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
	ringStats: DiagnosticRingStats;
	events: readonly DiagnosticEventRecord[];
	contributorErrors?: readonly DiagnosticContributorError[];
}>;

export type DiagnosticEncoder<TOut> = (
	bundle: Redacted<DiagnosticBundle>,
	options?: { maxBytes?: number },
) => TOut;

export type SinkEmitResult =
	| { ok: true; method: string; bytes: number }
	| { ok: false; reason: string; fallbackText?: string };

export type DiagnosticSink<TContext = void> = Readonly<{
	id: string;
	emit: (
		bundle: Redacted<DiagnosticBundle>,
		context?: TContext,
	) => Promise<SinkEmitResult>;
}>;

export type DiagnosticCaptureInput = Readonly<{
	fault: DiagnosticFault;
	causal?: Partial<CausalContext>;
	includeAsync?: boolean;
	asyncTimeoutMs?: number;
	policy?: RedactionPolicy;
	extraSlices?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}>;

export type DiagnosticCaptureResult = Readonly<{
	raw: DiagnosticBundle;
	redacted: Redacted<DiagnosticBundle>;
}>;

export type DiagnosticHub = Readonly<{
	registerContributor: <
		TSlice extends Record<string, unknown> = Record<string, unknown>,
	>(
		contributor: DiagnosticContributor<TSlice>,
	) => () => void;
	recordEvent: (input: DiagnosticEventInput) => void;
	latestSilentAlert: (withinMs?: number) => DiagnosticEventRecord | undefined;
	ringStats: () => DiagnosticRingStats;
	clearEvents: () => void;
	captureSync: (
		input: Omit<DiagnosticCaptureInput, "includeAsync" | "asyncTimeoutMs">,
	) => DiagnosticCaptureResult;
	capture: (input: DiagnosticCaptureInput) => Promise<DiagnosticCaptureResult>;
	emit: <TContext = void>(
		sink: DiagnosticSink<TContext>,
		input: DiagnosticCaptureInput,
		context?: TContext,
	) => Promise<SinkEmitResult>;
}>;
