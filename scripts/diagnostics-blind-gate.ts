import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type CausalContext,
	createDiagnosticHub,
	type DiagnosticBundle,
	type DiagnosticContributor,
	type DiagnosticEventInput,
	type DiagnosticFault,
	type DiagnosticSurface,
	encodeCanonicalJson,
	encodeClipboardMarkdownKv16KB,
	findLeakedSecrets,
	formatTextUtf8Bytes,
	type Redacted,
	type RedactionPolicy,
} from "../packages/contract/src/diagnostics/index.ts";
import {
	DeliveryId,
	MachineConnectionId,
	MachineId,
	RequestId,
	RunId,
	TraceId,
	WorkspaceId,
	WorkspaceSyncId,
} from "../packages/contract/src/ids.ts";
import { contractVersion } from "../packages/contract/src/version.ts";

export const TEXT_REPORT_MAX_BYTES = 16_384;
export const JSON_BUNDLE_MAX_BYTES = 32_768;
export const ROUTINE_FLOOD_COUNT = 120;

const RAW_USER_HOME_RE = /\/Users\/(?!<redacted>)[A-Za-z0-9._-]+/;
const BUDGET_FOOTER_RE =
	/--- END PUPA DIAGNOSTIC \| bytes=\d+\/16384 \| alerts=\d+\/\d+ \| info=\d+\/\d+ \| omitted=\d+ ---/;

export type FaultGateResult = Readonly<{
	id: string;
	kind: DiagnosticFault["kind"];
	primarySlice: string;
	passed: boolean;
	textBytes: number;
	jsonBytes: number;
	droppedByOverflow: number;
	leaksText: readonly string[];
	leaksJson: readonly string[];
	failures: readonly string[];
}>;

export type BlindLocalizationGateReport = Readonly<{
	passed: boolean;
	passedCount: number;
	totalCount: number;
	results: readonly FaultGateResult[];
}>;

type FaultScenario = Readonly<{
	id: string;
	surface: DiagnosticSurface;
	mode: "local" | "shared";
	causal: CausalContext;
	fault: DiagnosticFault;
	policy?: RedactionPolicy;
	contributors: readonly DiagnosticContributor[];
	earlyAlerts: readonly DiagnosticEventInput[];
	requiredTextClues: readonly string[];
	requiredEventNames: readonly string[];
	forbiddenSubstrings: readonly string[];
	forbiddenTextOnlySubstrings?: readonly string[];
	extraAssertions?: (ctx: {
		redacted: Redacted<DiagnosticBundle>;
		text: string;
		jsonParsed: DiagnosticBundle;
		latestSilentAlert: ReturnType<
			ReturnType<typeof createDiagnosticHub>["latestSilentAlert"]
		>;
	}) => readonly string[];
}>;

const buildHostileRenderError = (): Error => {
	const err = new TypeError(
		"Cannot read properties of undefined (reading 'steps')",
	);
	const vendorBefore = Array.from(
		{ length: 24 },
		(_, i) =>
			`    at reactDomStage_${i} (/Users/eve/pupa/node_modules/react-dom/cjs/react-dom-client.production.js:${1200 + i}:17)`,
	);
	const vendorAfter = Array.from(
		{ length: 24 },
		(_, i) =>
			`    at schedulerTick_${i} (/Users/eve/pupa/node_modules/react-dom/cjs/scheduler.production.js:${400 + i}:11)`,
	);
	err.stack = [
		"TypeError: Cannot read properties of undefined (reading 'steps')",
		...vendorBefore,
		"    at RunCard (/Users/eve/pupa/web/src/features/rooms/RunCard.tsx:88:14)",
		"    at TimelineList (/Users/eve/pupa/web/src/features/rooms/TimelineList.tsx:41:9)",
		...vendorAfter,
	].join("\n");

	const hostile = err as unknown as Record<string, unknown>;
	hostile.self = err;
	hostile.authToken = "pss_f5CrashErrorCanary1234567890";
	Object.defineProperty(hostile, "hostileGetter", {
		enumerable: true,
		get() {
			throw new Error("hostile getter exploded");
		},
	});
	return err;
};

const buildDesktopLogTail = (): readonly string[] => {
	const lines: string[] = [];
	for (let i = 1; i <= 21; i += 1) {
		lines.push(
			`2026-12-13T03:00:${String(i).padStart(2, "0")}Z [desktop] boot step ${String(i).padStart(2, "0")} ok`,
		);
	}
	lines.push(
		"2026-12-13T03:00:22Z [desktop] shell_env_failed: /bin/zsh timed out",
	);
	lines.push(
		"2026-12-13T03:00:23Z [desktop] machine auth pmt_f6DesktopLogCanary1234567890abcdef",
	);
	lines.push(
		"2026-12-13T03:00:24Z [desktop] log path /Users/carol/Library/Application Support/Pupa/pupa.log",
	);
	lines.push(
		"2026-12-13T03:00:25Z [desktop] database_in_use: lock held by pid 4812 at /Users/carol/Library/Application Support/Pupa/pgdata",
	);
	return lines;
};

const buildScenarios = (): readonly FaultScenario[] => {
	const f1Trace = TraceId.parse("trc_f1http0000000001");
	const f1Req = RequestId.parse("req_f1http000001");
	const f1Dlv = DeliveryId.parse("dlv_0123456789abcdef");
	const f1Route = `/api/deliveries/${f1Dlv}/messages`;

	const f2Trace = TraceId.parse("trc_f2sse00000000002");
	const f2Dlv = DeliveryId.parse("dlv_fedcba9876543210");

	const f3Trace = TraceId.parse("trc_f3lease000000003");
	const f3Machine = MachineId.parse("mch_1122334455667788");
	const f3Run = RunId.parse("run_aabbccddeeff0011");
	const f3Conn = MachineConnectionId.parse("mcn_9988776655443322");

	const f4Trace = TraceId.parse("trc_f4wsync000000004");
	const f4Workspace = WorkspaceId.parse("wsp_1234567890abcdef");
	const f4Sync = WorkspaceSyncId.parse("wsy_abcdef1234567890");
	const f4WorkspaceRoot = "/Users/dana/work/pupa-repo";

	const f5Trace = TraceId.parse("trc_f5crash000000005");
	const f5Dlv = DeliveryId.parse("dlv_0011223344556677");
	const f5Cycle: Record<string, unknown> = { boundary: "RoomErrorBoundary" };
	f5Cycle.self = f5Cycle;

	const f6Trace = TraceId.parse("trc_f6desk0000000006");

	return [
		{
			id: "F1",
			surface: "web",
			mode: "shared",
			causal: {
				traceId: f1Trace,
				requestId: f1Req,
				deliveryId: f1Dlv,
			},
			fault: {
				kind: "http",
				visibility: "ui-visible",
				faultClass: "system",
				method: "POST",
				route: f1Route,
				httpStatus: 500,
				code: "internal",
				uiMessageShown: "Pupa 服务出错了，请稍后重试。",
				surfaceMessage: `POST ${f1Route} failed with HTTP 500 internal after 403 origin_forbidden`,
				primarySlice: "http",
				error: new Error(
					"HTTP 500 internal loading /Users/alice/projects/pupa/.env",
				),
			},
			contributors: [
				{
					id: "http",
					priority: 95,
					collectSync: () => ({
						route: f1Route,
						method: "POST",
						httpStatus: 500,
						priorHttpStatus: 403,
						serverTiming: "db;dur=42.3, auth;dur=3.1",
						headers: {
							Authorization: "Bearer pmt_f1HttpBearerCanary1234567890",
							Cookie: "pupa_session=pss_f1HttpCookieCanary1234567890",
							"Set-Cookie":
								"pupa_session=pss_f1HttpSetCookieCanary99999; HttpOnly",
						},
						configPath: "/Users/alice/projects/pupa/local.env",
					}),
				},
				{
					id: "ui_runtime",
					priority: 60,
					collectSync: () => ({
						route: `/d/${f1Dlv}`,
						online: true,
					}),
				},
			],
			earlyAlerts: [
				{
					level: "warn",
					domain: "http",
					event: "http.origin_forbidden",
					traceId: f1Trace,
					fields: {
						httpStatus: 403,
						route: f1Route,
					},
				},
				{
					level: "error",
					domain: "http",
					event: "http.request_failed",
					traceId: f1Trace,
					fields: {
						httpStatus: 500,
						requestId: f1Req,
						serverTiming: "db;dur=42.3, auth;dur=3.1",
						cookie: "pupa_session=pss_f1HttpCookieCanary1234567890",
					},
				},
			],
			requiredTextClues: [
				f1Trace,
				f1Req,
				f1Route,
				"http=500",
				"code=internal",
				"db;dur=42.3, auth;dur=3.1",
				"priorHttpStatus: 403",
			],
			requiredEventNames: ["http.origin_forbidden", "http.request_failed"],
			forbiddenSubstrings: [
				"pmt_f1HttpBearerCanary1234567890",
				"pss_f1HttpCookieCanary1234567890",
				"pss_f1HttpSetCookieCanary99999",
				"/Users/alice",
			],
		},
		{
			id: "F2",
			surface: "web",
			mode: "shared",
			causal: {
				traceId: f2Trace,
				deliveryId: f2Dlv,
				lastSeq: 418,
			},
			fault: {
				kind: "sse",
				visibility: "silent",
				faultClass: "system",
				code: "reconnect_stalled",
				lastSeq: 418,
				surfaceMessage: "SSE stream stalled after malformed frame at seq 418",
				primarySlice: "sse",
			},
			contributors: [
				{
					id: "sse",
					priority: 95,
					collectSync: () => ({
						streamUrl: `https://pupa.example.invalid/api/deliveries/${f2Dlv}/events?contract=2.1.0&trace=${f2Trace}&token=pss_f2SseQueryCanary1234567890`,
						lastSeq: 418,
						consecutiveFailures: 7,
						reconnectDurationMs: 48250,
						lastMalformedReason: "invalid_json_frame",
						cachePath: "/Users/bob/.cache/pupa/sse.log",
					}),
				},
			],
			earlyAlerts: [
				{
					level: "error",
					domain: "sse",
					event: "sse.malformed_frame",
					traceId: f2Trace,
					fields: {
						visibility: "silent",
						lastSeq: 418,
						reason: "invalid_json_frame",
						cookie: "pupa_session=pss_f2SseCookieCanary1234567890",
					},
				},
				{
					level: "warn",
					domain: "sse",
					event: "sse.reconnect_stalled",
					traceId: f2Trace,
					fields: {
						visibility: "silent",
						consecutiveFailures: 7,
						reconnectDurationMs: 48250,
					},
				},
			],
			requiredTextClues: [
				f2Trace,
				"code=reconnect_stalled",
				"visibility=silent",
				"lastSeq=418",
				"consecutiveFailures: 7",
				"reconnectDurationMs: 48250",
				`trace=${f2Trace}`,
			],
			requiredEventNames: ["sse.malformed_frame", "sse.reconnect_stalled"],
			forbiddenSubstrings: [
				"pss_f2SseQueryCanary1234567890",
				"pss_f2SseCookieCanary1234567890",
				"/Users/bob",
			],
			extraAssertions: ({ latestSilentAlert }) => {
				if (latestSilentAlert === undefined) {
					return [
						"expected hub.latestSilentAlert() to capture silent SSE alert",
					];
				}
				return [];
			},
		},
		{
			id: "F3",
			surface: "machine",
			mode: "shared",
			causal: {
				traceId: f3Trace,
				machineId: f3Machine,
				runId: f3Run,
				connectionId: f3Conn,
				leaseEpoch: 14,
			},
			fault: {
				kind: "machine_lease",
				visibility: "silent",
				faultClass: "system",
				code: "steps_fenced",
				httpStatus: 404,
				surfaceMessage:
					"Machine steps fenced (404 steps_fenced) after 409 session_expired",
				primarySlice: "machine_runs",
			},
			contributors: [
				{
					id: "machine_runs",
					priority: 95,
					collectSync: () => ({
						machineId: f3Machine,
						runId: f3Run,
						connectionId: f3Conn,
						leaseEpoch: 14,
						fenceReason: "steps_fenced",
						priorFenceStatus: 409,
						priorFenceReason: "session_expired",
						authorization: "Bearer pmt_f3MachineTokenCanary1234567890abcdef",
						machineDir: "/Users/devrunner/.pupa/machine",
					}),
				},
			],
			earlyAlerts: [
				{
					level: "warn",
					domain: "machine_runs",
					event: "machine.session_expired",
					traceId: f3Trace,
					fields: {
						status: 409,
						fenceReason: "session_expired",
						connectionId: f3Conn,
						leaseEpoch: 13,
					},
				},
				{
					level: "error",
					domain: "machine_runs",
					event: "machine.steps_fenced",
					traceId: f3Trace,
					fields: {
						status: 404,
						fenceReason: "steps_fenced",
						machineId: f3Machine,
						runId: f3Run,
						leaseEpoch: 14,
						token: "pmt_f3MachineTokenCanary1234567890abcdef",
					},
				},
			],
			requiredTextClues: [
				f3Trace,
				f3Machine,
				f3Run,
				f3Conn,
				"leaseEpoch=14",
				"code=steps_fenced",
				"http=404",
				"session_expired",
				"fenceReason: steps_fenced",
			],
			requiredEventNames: ["machine.session_expired", "machine.steps_fenced"],
			forbiddenSubstrings: [
				"pmt_f3MachineTokenCanary1234567890abcdef",
				"/Users/devrunner",
			],
		},
		{
			id: "F4",
			surface: "machine",
			mode: "shared",
			causal: {
				traceId: f4Trace,
				workspaceId: f4Workspace,
				syncId: f4Sync,
			},
			policy: {
				identityMode: "strict",
				workspaceRoots: [f4WorkspaceRoot],
			},
			fault: {
				kind: "workspace_sync",
				visibility: "ui-visible",
				faultClass: "system",
				code: "manifest_conflict",
				httpStatus: 409,
				surfaceMessage:
					"Workspace sync failed (409 manifest_conflict) after scan_limit warning",
				primarySlice: "workspaces",
			},
			contributors: [
				{
					id: "workspaces",
					priority: 95,
					collectSync: () => ({
						workspaceId: f4Workspace,
						syncId: f4Sync,
						reason: "manifest_conflict",
						warningReason: "scan_limit",
						httpStatus: 409,
						workspaceDir: `${f4WorkspaceRoot}/packages/app`,
						presignedUrl:
							"https://s3.example.invalid/pupa-blobs/obj1?X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261213&X-Amz-Signature=deadbeef0123456789abcdef0123456789abcdef&X-Amz-Security-Token=FwoGZXIvYXdzEBYaDKcanaryTokenValue99999",
					}),
				},
			],
			earlyAlerts: [
				{
					level: "warn",
					domain: "workspaces",
					event: "workspace.scan_limit",
					traceId: f4Trace,
					fields: {
						workspaceId: f4Workspace,
						reason: "scan_limit",
						dir: `${f4WorkspaceRoot}/large-assets`,
					},
				},
				{
					level: "error",
					domain: "workspaces",
					event: "workspace.sync_failed",
					traceId: f4Trace,
					fields: {
						workspaceId: f4Workspace,
						syncId: f4Sync,
						reason: "manifest_conflict",
						httpStatus: 409,
					},
				},
			],
			requiredTextClues: [
				f4Trace,
				f4Workspace,
				f4Sync,
				"code=manifest_conflict",
				"http=409",
				"scan_limit",
				"<workspace>/packages/app",
			],
			requiredEventNames: ["workspace.scan_limit", "workspace.sync_failed"],
			forbiddenSubstrings: [
				"deadbeef0123456789abcdef0123456789abcdef",
				"AKIAIOSFODNN7EXAMPLE",
				"FwoGZXIvYXdzEBYaDKcanaryTokenValue99999",
				"/Users/dana",
			],
		},
		{
			id: "F5",
			surface: "web",
			mode: "shared",
			causal: {
				traceId: f5Trace,
				deliveryId: f5Dlv,
			},
			fault: {
				kind: "render_crash",
				visibility: "ui-visible",
				faultClass: "system",
				code: "react_error_boundary",
				componentStack:
					"\n    at RunCard\n    at TimelineList\n    at DeliveryRoom",
				uiMessageShown: "界面渲染遇到意外错误",
				surfaceMessage:
					"TypeError: Cannot read properties of undefined (reading 'steps')",
				primarySlice: "ui_render",
				error: buildHostileRenderError(),
			},
			contributors: [
				{
					id: "ui_render",
					priority: 95,
					collectSync: () => ({
						boundary: "RoomErrorBoundary",
						component: "RunCard",
						cycleState: f5Cycle,
					}),
				},
			],
			earlyAlerts: [
				{
					level: "error",
					domain: "ui_render",
					event: "react.error_boundary_caught",
					traceId: f5Trace,
					fields: {
						boundary: "RoomErrorBoundary",
						component: "RunCard",
					},
				},
			],
			requiredTextClues: [
				f5Trace,
				"code=react_error_boundary",
				"web/src/features/rooms/RunCard.tsx:88:14",
				"component_stack:",
				"RunCard",
				"[Circular]",
			],
			requiredEventNames: ["react.error_boundary_caught"],
			forbiddenSubstrings: ["pss_f5CrashErrorCanary1234567890", "/Users/eve"],
			forbiddenTextOnlySubstrings: ["node_modules/react-dom/"],
			extraAssertions: ({ jsonParsed }) => {
				const errs: string[] = [];
				const errObj = jsonParsed.fault.error as
					| Record<string, unknown>
					| undefined;
				if (errObj?.self !== "[Circular]") {
					errs.push(
						`expected fault.error.self === "[Circular]", got ${String(errObj?.self)}`,
					);
				}
				if (errObj?.hostileGetter !== "[UnreadableProperty]") {
					errs.push(
						`expected fault.error.hostileGetter === "[UnreadableProperty]", got ${String(errObj?.hostileGetter)}`,
					);
				}
				return errs;
			},
		},
		{
			id: "F6",
			surface: "desktop-local",
			mode: "local",
			causal: {
				traceId: f6Trace,
			},
			fault: {
				kind: "desktop_boot_sandbox",
				visibility: "ui-visible",
				faultClass: "system",
				code: "database_in_use",
				uiMessageShown: "Pupa 数据库正被另一个进程占用",
				surfaceMessage:
					"Desktop boot failed with database_in_use after shell_env_failed",
				primarySlice: "desktop",
			},
			contributors: [
				{
					id: "desktop",
					priority: 95,
					collectAsync: async () => ({
						mode: "this-computer",
						shellEnvMode: "failed",
						pathEntries: 4,
						isPackaged: true,
						startupPerfSummary: "boot=1420ms shell_env=610ms db_open=timeout",
						logTailIncluded: true,
						logTail: buildDesktopLogTail(),
					}),
				},
			],
			earlyAlerts: [
				{
					level: "warn",
					domain: "desktop",
					event: "desktop.shell_env_failed",
					traceId: f6Trace,
					fields: {
						shellEnvMode: "failed",
						pathEntries: 4,
					},
				},
				{
					level: "error",
					domain: "desktop",
					event: "desktop.database_in_use",
					traceId: f6Trace,
					fields: {
						code: "database_in_use",
						lockPid: 4812,
						token: "pmt_f6DesktopAlertCanary9876543210",
					},
				},
			],
			requiredTextClues: [
				f6Trace,
				"code=database_in_use",
				"shellEnvMode: failed",
				"pathEntries: 4",
				"startupPerfSummary: boot=1420ms shell_env=610ms db_open=timeout",
				"lock held by pid 4812",
				"/Users/<redacted>/",
				"[REDACTED_TOKEN]",
			],
			requiredEventNames: [
				"desktop.shell_env_failed",
				"desktop.database_in_use",
			],
			forbiddenSubstrings: [
				"pmt_f6DesktopLogCanary1234567890abcdef",
				"pmt_f6DesktopAlertCanary9876543210",
				"/Users/carol",
			],
			extraAssertions: ({ jsonParsed }) => {
				const tail = jsonParsed.slices.desktop?.logTail;
				if (!Array.isArray(tail) || tail.length !== 25) {
					return [
						`expected 25 redacted desktop logTail lines, got ${Array.isArray(tail) ? tail.length : typeof tail}`,
					];
				}
				return [];
			},
		},
	];
};

const evaluateScenario = async (
	scenario: FaultScenario,
): Promise<FaultGateResult> => {
	const failures: string[] = [];
	let currentMonoMs = 1_000;
	const fixedAt = "2026-12-13T03:00:00.000Z";

	const hub = createDiagnosticHub({
		surface: scenario.surface,
		runtime: {
			appVersion: "0.1.6",
			contractWeb: contractVersion.web,
			contractMachine: contractVersion.machine,
			serverContract: contractVersion.web,
			contractSkew: "ok",
			os: "darwin-arm64",
			engine: "Node v24",
			mode: scenario.mode,
		},
		defaultPolicy: scenario.policy ?? { identityMode: "strict" },
		ringBuffer: {
			alertCapacity: 32,
			routineCapacity: 64,
			rateWindowMs: 1_000,
			now: () => currentMonoMs,
			clock: () => fixedAt,
		},
		clock: () => fixedAt,
	});

	for (const contributor of scenario.contributors) {
		hub.registerContributor(contributor);
	}

	for (const alert of scenario.earlyAlerts) {
		hub.recordEvent({
			...alert,
			monoMs: currentMonoMs,
			at: fixedAt,
		});
		currentMonoMs += 100;
	}

	for (let i = 0; i < ROUTINE_FLOOD_COUNT; i += 1) {
		currentMonoMs += 1_100;
		hub.recordEvent({
			level: "info",
			domain: "heartbeat",
			event: `routine.tick_${i % 16}`,
			monoMs: currentMonoMs,
			at: fixedAt,
			fields: { seq: i, detail: `routine_event_payload_${i}` },
		});
	}

	const { redacted } = await hub.capture({
		fault: scenario.fault,
		causal: scenario.causal,
		...(scenario.policy === undefined ? {} : { policy: scenario.policy }),
	});

	if (redacted.ringStats.droppedByOverflow <= 0) {
		failures.push(
			`expected ringStats.droppedByOverflow > 0 after ${ROUTINE_FLOOD_COUNT} routine events, got ${redacted.ringStats.droppedByOverflow}`,
		);
	}

	const text = encodeClipboardMarkdownKv16KB(redacted);
	const textBytes = formatTextUtf8Bytes(text);
	const json = encodeCanonicalJson(redacted, {
		maxBytes: JSON_BUNDLE_MAX_BYTES,
	});
	const jsonBytes = formatTextUtf8Bytes(json);

	if (textBytes > TEXT_REPORT_MAX_BYTES) {
		failures.push(
			`text report exceeded ${TEXT_REPORT_MAX_BYTES}B: got ${textBytes}B`,
		);
	}
	if (text.includes("\uFFFD")) {
		failures.push("text report contains replacement character U+FFFD");
	}
	if (!text.includes("=== PUPA DIAGNOSTIC REPORT v1 ===")) {
		failures.push(
			"text report missing header '=== PUPA DIAGNOSTIC REPORT v1 ==='",
		);
	}
	if (!BUDGET_FOOTER_RE.test(text)) {
		failures.push("text report missing budget footer");
	}
	const primaryTag = `[slice:${scenario.fault.primarySlice} PRIMARY]`;
	if (!text.includes(primaryTag)) {
		failures.push(`text report missing primary slice header '${primaryTag}'`);
	}

	const eventsIdx = text.indexOf("## Recent Events");
	if (eventsIdx < 0) {
		failures.push("text report missing '## Recent Events' section");
	}
	const eventsSection = eventsIdx >= 0 ? text.slice(eventsIdx) : "";
	for (const eventName of scenario.requiredEventNames) {
		if (!eventsSection.includes(eventName)) {
			failures.push(
				`early alert '${eventName}' did not survive routine flood in Recent Events`,
			);
		}
	}

	for (const clue of scenario.requiredTextClues) {
		if (!text.includes(clue)) {
			failures.push(`text report missing required clue: ${clue}`);
		}
	}

	const leaksText = findLeakedSecrets(text);
	if (leaksText.length > 0) {
		failures.push(`text report leaked secrets: ${leaksText.join(", ")}`);
	}
	if (RAW_USER_HOME_RE.test(text)) {
		failures.push("text report leaked raw /Users/<name> path");
	}
	for (const forbidden of scenario.forbiddenSubstrings) {
		if (text.includes(forbidden)) {
			failures.push(`text report leaked forbidden canary: ${forbidden}`);
		}
	}
	for (const forbidden of scenario.forbiddenTextOnlySubstrings ?? []) {
		if (text.includes(forbidden)) {
			failures.push(`text report kept forbidden noise: ${forbidden}`);
		}
	}

	let jsonParsed: DiagnosticBundle | undefined;
	if (jsonBytes > JSON_BUNDLE_MAX_BYTES) {
		failures.push(
			`canonical JSON exceeded ${JSON_BUNDLE_MAX_BYTES}B: got ${jsonBytes}B`,
		);
	}
	try {
		jsonParsed = JSON.parse(json) as DiagnosticBundle;
	} catch (error) {
		failures.push(
			`canonical JSON failed JSON.parse: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (jsonParsed !== undefined) {
		if (jsonParsed.redactionVersion !== "pupa.redacted.v1") {
			failures.push(
				`unexpected redactionVersion: ${String(jsonParsed.redactionVersion)}`,
			);
		}
		if (jsonParsed.causal.traceId !== scenario.causal.traceId) {
			failures.push(
				`canonical JSON traceId mismatch: expected ${scenario.causal.traceId}, got ${String(jsonParsed.causal.traceId)}`,
			);
		}
		if (jsonParsed.fault.kind !== scenario.fault.kind) {
			failures.push(
				`canonical JSON fault.kind mismatch: expected ${scenario.fault.kind}, got ${String(jsonParsed.fault.kind)}`,
			);
		}
	}

	const leaksJson = findLeakedSecrets(json);
	if (leaksJson.length > 0) {
		failures.push(`canonical JSON leaked secrets: ${leaksJson.join(", ")}`);
	}
	if (RAW_USER_HOME_RE.test(json)) {
		failures.push("canonical JSON leaked raw /Users/<name> path");
	}
	for (const forbidden of scenario.forbiddenSubstrings) {
		if (json.includes(forbidden)) {
			failures.push(`canonical JSON leaked forbidden canary: ${forbidden}`);
		}
	}

	if (scenario.extraAssertions !== undefined && jsonParsed !== undefined) {
		failures.push(
			...scenario.extraAssertions({
				redacted,
				text,
				jsonParsed,
				latestSilentAlert: hub.latestSilentAlert(300_000),
			}),
		);
	}

	return {
		id: scenario.id,
		kind: scenario.fault.kind,
		primarySlice: scenario.fault.primarySlice,
		passed: failures.length === 0,
		textBytes,
		jsonBytes,
		droppedByOverflow: redacted.ringStats.droppedByOverflow,
		leaksText,
		leaksJson,
		failures,
	};
};

export const runBlindLocalizationGate =
	async (): Promise<BlindLocalizationGateReport> => {
		const scenarios = buildScenarios();
		const results: FaultGateResult[] = [];
		for (const scenario of scenarios) {
			results.push(await evaluateScenario(scenario));
		}
		const passedCount = results.filter((r) => r.passed).length;
		return {
			passed: passedCount === results.length,
			passedCount,
			totalCount: results.length,
			results,
		};
	};

const isMainEntry = (): boolean => {
	const arg = process.argv[1];
	if (arg === undefined) return false;
	try {
		return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(arg);
	} catch {
		return fileURLToPath(import.meta.url) === resolve(arg);
	}
};

if (isMainEntry()) {
	const report = await runBlindLocalizationGate();
	for (const result of report.results) {
		const status = result.passed ? "PASS" : "FAIL";
		process.stdout.write(
			`${status} ${result.id} (${result.kind} -> ${result.primarySlice}) text=${result.textBytes}B/${TEXT_REPORT_MAX_BYTES}B json=${result.jsonBytes}B/${JSON_BUNDLE_MAX_BYTES}B evicted=${result.droppedByOverflow} leaks=${result.leaksText.length + result.leaksJson.length}\n`,
		);
		for (const failure of result.failures) {
			process.stderr.write(`  - ${result.id}: ${failure}\n`);
		}
	}
	process.stdout.write(
		`Blind localization gate: ${report.passedCount}/${report.totalCount} fault classes passed.\n`,
	);
	process.exitCode = report.passed ? 0 : 1;
}
