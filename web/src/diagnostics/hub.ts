import {
	createDiagnosticHub,
	parseEdgeRequestId,
	parseOtelTraceId,
} from "@pupa/contract/diagnostics/index.ts";
import type {
	CausalContext,
	DiagnosticEventRecord,
	DiagnosticFault,
	DiagnosticHub,
	DiagnosticRuntime,
	SinkEmitResult,
} from "@pupa/contract/diagnostics/types.ts";
import { RequestId, type TraceId } from "@pupa/contract/ids.ts";
import { contractVersion } from "@pupa/contract/version.ts";
import { useSyncExternalStore } from "react";
import { t } from "../i18n.ts";
import {
	captureCopyParent,
	createWebClipboardSink,
	type DomElementLike,
	getDesktopDiagBridge,
	webGlobals,
} from "./clipboard-sink.ts";

export const SILENT_ALERT_WINDOW_MS = 300_000;

export type LastHttpCorrelation = Readonly<{
	traceId?: TraceId;
	requestId?: RequestId;
	otelTraceId?: string;
	edgeRequestId?: string;
	method: string;
	route: string;
	status: number;
}>;

let accountEpoch = 0;
let acknowledgedMonoMs = -1;
let manualCopyText: string | null = null;
let lastHttp: LastHttpCorrelation | undefined;
let silentExpiryTimer: ReturnType<typeof setTimeout> | undefined;

const silentListeners = new Set<() => void>();
const manualListeners = new Set<() => void>();

const nowMono = () =>
	typeof performance !== "undefined" ? performance.now() : Date.now();
const notify = (set: Set<() => void>) => {
	for (const fn of set) fn();
};

export const scrubRoutePath = (pathname: string): string =>
	pathname
		.replace(
			/\/(invite|join|entry|object-transfer)\/[^/?#]+/gi,
			"/$1/[REDACTED]",
		)
		.replace(/\b(inv|pmt|pss|pek)_[A-Za-z0-9_-]{8,}/g, "$1_[REDACTED]");

export function recordHttpCorrelation(
	entry: LastHttpCorrelation,
	epoch?: number,
): void {
	if (epoch !== undefined && epoch !== accountEpoch) return;
	const includeEdgeIds = entry.requestId === undefined;
	lastHttp = {
		...(entry.traceId ? { traceId: entry.traceId } : {}),
		...(entry.requestId ? { requestId: entry.requestId } : {}),
		...(includeEdgeIds && entry.otelTraceId
			? { otelTraceId: entry.otelTraceId }
			: {}),
		...(includeEdgeIds && entry.edgeRequestId
			? { edgeRequestId: entry.edgeRequestId }
			: {}),
		method: entry.method,
		route: scrubRoutePath(entry.route),
		status: entry.status,
	};
}

const summarizePerf = (): Record<string, unknown> | undefined => {
	try {
		const snap = webGlobals.__pupaPerf?.snapshot?.();
		if (!snap) return undefined;
		const active: Record<string, string> = {};
		const phases = snap.phases;
		if (phases && typeof phases === "object") {
			for (const [k, s] of Object.entries(
				phases as Record<
					string,
					{ count: number; p95Ms: number; maxMs: number }
				>,
			)) {
				if (s.count > 0) {
					active[k] =
						`n=${s.count} p95=${s.p95Ms.toFixed(1)}ms max=${s.maxMs.toFixed(1)}ms`;
				}
			}
		}
		return {
			measures: snap.measures,
			...(Object.keys(active).length ? { phases: active } : {}),
		};
	} catch {
		return undefined;
	}
};

const baseHub = createDiagnosticHub({
	surface: () => (getDesktopDiagBridge() ? "desktop" : "web"),
	defaultAsyncTimeoutMs: 750,
	runtime: (): DiagnosticRuntime => ({
		appVersion: "web",
		contractWeb: contractVersion.web,
		contractMachine: contractVersion.machine,
		os: webGlobals.navigator?.platform || "unknown",
		engine: webGlobals.navigator?.userAgent || "browser",
	}),
});

baseHub.registerContributor({
	id: "ui_runtime",
	priority: 60,
	collectSync: () => {
		const perf = summarizePerf();
		return {
			route: scrubRoutePath(webGlobals.location?.pathname || "/"),
			online: webGlobals.navigator?.onLine !== false,
			isSecureContext: Boolean(webGlobals.window?.isSecureContext),
			visibilityState: webGlobals.document?.visibilityState || "unknown",
			...(lastHttp ? { lastHttp } : {}),
			...(perf ? { perf } : {}),
		};
	},
});

baseHub.registerContributor({
	id: "desktop",
	priority: 70,
	timeoutMs: 750,
	collectAsync: async (_signal, ctx) => {
		const f = ctx?.fault;
		return getDesktopDiagBridge()?.getDesktopDiagnostics?.(
			f
				? {
						faultKind: f.kind,
						...("httpStatus" in f && typeof f.httpStatus === "number"
							? { httpStatus: f.httpStatus }
							: {}),
					}
				: undefined,
		);
	},
});

const clearSilentTimer = () => {
	if (silentExpiryTimer !== undefined) {
		clearTimeout(silentExpiryTimer);
		silentExpiryTimer = undefined;
	}
};

const scheduleSilentExpiry = (latest: DiagnosticEventRecord | undefined) => {
	clearSilentTimer();
	if (!silentListeners.size || !latest || latest.monoMs <= acknowledgedMonoMs) {
		return;
	}
	silentExpiryTimer = setTimeout(
		() => {
			silentExpiryTimer = undefined;
			notify(silentListeners);
		},
		Math.max(1, SILENT_ALERT_WINDOW_MS - (nowMono() - latest.monoMs) + 50),
	);
};

export const hasUnacknowledgedSilentAlert = (): boolean => {
	const latest = baseHub.latestSilentAlert(SILENT_ALERT_WINDOW_MS);
	return latest !== undefined && latest.monoMs > acknowledgedMonoMs;
};

export const acknowledgeSilentAlerts = (): void => {
	const latest = baseHub.latestSilentAlert(SILENT_ALERT_WINDOW_MS);
	const next = Math.max(acknowledgedMonoMs, latest?.monoMs ?? nowMono());
	if (next === acknowledgedMonoMs) return;
	acknowledgedMonoMs = next;
	clearSilentTimer();
	notify(silentListeners);
};

export const useHasSilentAlert = (): boolean =>
	useSyncExternalStore(
		(fn) => {
			silentListeners.add(fn);
			scheduleSilentExpiry(baseHub.latestSilentAlert(SILENT_ALERT_WINDOW_MS));
			return () => {
				silentListeners.delete(fn);
				if (!silentListeners.size) clearSilentTimer();
			};
		},
		hasUnacknowledgedSilentAlert,
		() => false,
	);

export const webDiagnostics: DiagnosticHub = {
	...baseHub,
	recordEvent(input) {
		baseHub.recordEvent(input);
		if (input.level !== "info" && input.fields?.visibility !== "ui-visible") {
			scheduleSilentExpiry(baseHub.latestSilentAlert(SILENT_ALERT_WINDOW_MS));
			notify(silentListeners);
		}
	},
	clearEvents() {
		baseHub.clearEvents();
		acknowledgedMonoMs = -1;
		clearSilentTimer();
		notify(silentListeners);
	},
};

export const openManualCopy = (text: string): void => {
	manualCopyText = text;
	notify(manualListeners);
};

export const closeManualCopy = (): void => {
	if (manualCopyText === null) return;
	manualCopyText = null;
	notify(manualListeners);
};

export const getManualCopyText = (): string | null => manualCopyText;

export const getDiagnosticAccountEpoch = (): number => accountEpoch;

export const resetAccountDiagnostics = (): void => {
	accountEpoch += 1;
	lastHttp = undefined;
	webDiagnostics.clearEvents();
	closeManualCopy();
};

export const useManualCopyText = (): string | null =>
	useSyncExternalStore(
		(fn) => {
			manualListeners.add(fn);
			return () => {
				manualListeners.delete(fn);
			};
		},
		() => manualCopyText,
		() => null,
	);

export const shouldShowCopyDiagnostics = (
	fault: DiagnosticFault,
	variant: "inline" | "banner" | "menu" = "inline",
): boolean => variant === "menu" || fault.faultClass !== "expected-validation";

export const deriveRenderCrashFault = (
	error: unknown,
	componentStack?: string,
): DiagnosticFault => ({
	kind: "render_crash",
	visibility: "ui-visible",
	faultClass: "system",
	code: "react_error_boundary",
	...(componentStack ? { componentStack } : {}),
	uiMessageShown: t("页面出现异常", "Something went wrong"),
	surfaceMessage:
		error instanceof Error ? `${error.name}: ${error.message}` : String(error),
	primarySlice: "ui_render",
	error,
});

export const recordRenderCrash = (
	error: unknown,
	componentStack?: string,
): void =>
	webDiagnostics.recordEvent({
		level: "error",
		domain: "ui_render",
		event: "react_error_boundary",
		fields: {
			visibility: "ui-visible",
			...(componentStack ? { componentStack } : {}),
			error,
		},
	});

export const buildManualDiagnosticFault = (): {
	fault: DiagnosticFault;
	causal?: Partial<CausalContext>;
} => {
	const a = webDiagnostics.latestSilentAlert(SILENT_ALERT_WINDOW_MS);
	if (!a) {
		const fallbackCausal: Partial<CausalContext> | undefined =
			lastHttp &&
			(lastHttp.traceId ||
				lastHttp.requestId ||
				lastHttp.otelTraceId ||
				lastHttp.edgeRequestId)
				? {
						...(lastHttp.traceId ? { traceId: lastHttp.traceId } : {}),
						...(lastHttp.requestId ? { requestId: lastHttp.requestId } : {}),
						...(lastHttp.otelTraceId
							? { otelTraceId: lastHttp.otelTraceId }
							: {}),
						...(lastHttp.edgeRequestId
							? { edgeRequestId: lastHttp.edgeRequestId }
							: {}),
					}
				: undefined;
		return {
			fault: {
				kind: "domain",
				domain: "manual",
				visibility: "manual-capture",
				faultClass: "system",
				code: "manual_snapshot",
				surfaceMessage: "Manual diagnostic snapshot",
				primarySlice: "ui_runtime",
			},
			...(fallbackCausal ? { causal: fallbackCausal } : {}),
		};
	}
	const base = {
		visibility: "silent" as const,
		faultClass: "system" as const,
		surfaceMessage: `${a.domain}:${a.event}`,
	};
	const parsedReq =
		typeof a.fields.requestId === "string"
			? RequestId.safeParse(a.fields.requestId)
			: undefined;
	const reqId = parsedReq?.success ? parsedReq.data : undefined;
	const includeEdgeIds = reqId === undefined;
	const otelTraceId =
		includeEdgeIds && typeof a.fields.otelTraceId === "string"
			? parseOtelTraceId(a.fields.otelTraceId)
			: undefined;
	const edgeRequestId =
		includeEdgeIds && typeof a.fields.edgeRequestId === "string"
			? parseEdgeRequestId(a.fields.edgeRequestId)
			: undefined;
	const causal =
		a.traceId || reqId || otelTraceId || edgeRequestId
			? {
					...(a.traceId ? { traceId: a.traceId } : {}),
					...(reqId ? { requestId: reqId } : {}),
					...(otelTraceId ? { otelTraceId } : {}),
					...(edgeRequestId ? { edgeRequestId } : {}),
				}
			: undefined;
	if (a.domain === "sse") {
		const { lastSeq, seq } = a.fields;
		return {
			fault: {
				...base,
				kind: "sse",
				code:
					a.event === "feed.frame_malformed"
						? "malformed_frame"
						: a.event === "feed.frame_unrecognized"
							? "unrecognized_frame"
							: "reconnect_stalled",
				lastSeq:
					typeof lastSeq === "number"
						? lastSeq
						: typeof seq === "number"
							? seq
							: 0,
				primarySlice: "sse",
			},
			causal,
		};
	}
	if (a.domain === "http" || a.event.startsWith("http.")) {
		const { route, method, status, code, rawCode, message } = a.fields;
		return {
			fault: {
				...base,
				kind: "http",
				route: typeof route === "string" ? route : "unknown",
				method: typeof method === "string" ? method : "GET",
				...(typeof status === "number" ? { httpStatus: status } : {}),
				code:
					typeof code === "string"
						? code
						: typeof rawCode === "string"
							? rawCode
							: a.event,
				surfaceMessage:
					typeof message === "string" && message.length > 0
						? message
						: `${a.domain}:${a.event}`,
				primarySlice:
					a.domain === "workspaces" || a.domain === "images"
						? a.domain
						: "http",
			},
			causal,
		};
	}
	return {
		fault: {
			...base,
			kind: "domain",
			domain: a.domain,
			code: a.event,
			primarySlice: a.domain,
		},
		causal,
	};
};

const webClipboardSink = createWebClipboardSink();

export type CopyDiagnosticsOptions = {
	causal?: Partial<CausalContext>;
	anchorElement?: DomElementLike | null;
	includeAsync?: boolean;
	asyncTimeoutMs?: number;
	extraSlices?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
};

export const copyDiagnostics = async (
	fault: DiagnosticFault,
	{ anchorElement, ...rest }: CopyDiagnosticsOptions = {},
): Promise<SinkEmitResult> => {
	const epoch = accountEpoch;
	const isCancelled = () => epoch !== accountEpoch;
	const copyParent = captureCopyParent(anchorElement);
	acknowledgeSilentAlerts();
	const { redacted } = await webDiagnostics.capture({ fault, ...rest });
	if (isCancelled()) return { ok: false, reason: "account_changed" };
	const result = await webClipboardSink.emit(redacted, {
		anchorElement,
		copyParent,
		isCancelled,
	});
	if (isCancelled()) return { ok: false, reason: "account_changed" };
	if (!result.ok && result.fallbackText !== undefined) {
		openManualCopy(result.fallbackText);
	}
	return result;
};

type EventTargetLike = {
	addEventListener: (
		type: string,
		listener: (event: Record<string, unknown>) => void,
	) => void;
	removeEventListener: (
		type: string,
		listener: (event: Record<string, unknown>) => void,
	) => void;
};

let uninstallGlobalHooks: (() => void) | null = null;

export const installGlobalErrorHooks = (
	target?: EventTargetLike,
): (() => void) => {
	if (!target && uninstallGlobalHooks) return uninstallGlobalHooks;
	const host = target ?? webGlobals.window;
	if (typeof host?.addEventListener !== "function") return () => {};
	const et = host as EventTargetLike;
	const onError = (e: Record<string, unknown>) => {
		const msg =
			typeof e.message === "string" && e.message ? e.message : undefined;
		if (msg?.startsWith("ResizeObserver loop")) return;
		webDiagnostics.recordEvent({
			level: "error",
			domain: "ui_render",
			event: "window_error",
			fields: {
				message: msg,
				filename:
					typeof e.filename === "string" && e.filename ? e.filename : undefined,
				lineno: typeof e.lineno === "number" ? e.lineno : undefined,
				colno: typeof e.colno === "number" ? e.colno : undefined,
				error: e.error,
			},
		});
	};
	const onRej = (e: Record<string, unknown>) =>
		webDiagnostics.recordEvent({
			level: "error",
			domain: "ui_render",
			event: "unhandled_rejection",
			fields: { reason: e.reason },
		});
	et.addEventListener("error", onError);
	et.addEventListener("unhandledrejection", onRej);
	const cleanup = () => {
		et.removeEventListener("error", onError);
		et.removeEventListener("unhandledrejection", onRej);
		if (!target) uninstallGlobalHooks = null;
	};
	if (!target) uninstallGlobalHooks = cleanup;
	return cleanup;
};
