import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeClipboardMarkdownKv16KB } from "@pupa/contract/diagnostics/encode-text.ts";
import { findLeakedSecrets } from "@pupa/contract/diagnostics/redact.ts";
import type { DiagnosticFault } from "@pupa/contract/diagnostics/types.ts";
import { formatTextUtf8Bytes } from "@pupa/contract/diagnostics/utf8.ts";
import { newId } from "@pupa/contract/ids.ts";
import {
	createWebClipboardSink,
	type DomElementLike,
	type DomParentLike,
} from "./clipboard-sink.ts";
import { recordClientError } from "./http.ts";
import {
	acknowledgeSilentAlerts,
	buildManualDiagnosticFault,
	closeManualCopy,
	copyDiagnostics,
	deriveRenderCrashFault,
	getDiagnosticAccountEpoch,
	getManualCopyText,
	hasUnacknowledgedSilentAlert,
	installGlobalErrorHooks,
	openManualCopy,
	recordRenderCrash,
	resetAccountDiagnostics,
	scrubRoutePath,
	setDiagnosticRuntimeMode,
	shouldShowCopyDiagnostics,
	webDiagnostics,
} from "./hub.ts";

const makeSystemFault = (
	overrides: Partial<Extract<DiagnosticFault, { kind: "http" }>> = {},
): DiagnosticFault => ({
	kind: "http",
	visibility: "ui-visible",
	faultClass: "system",
	route: "/api/deliveries",
	method: "GET",
	httpStatus: 503,
	code: "internal",
	uiMessageShown: "Pupa 服务出错了，请稍后重试。",
	surfaceMessage: "WorkspaceBlobUnavailableError",
	primarySlice: "http",
	...overrides,
});

const withGlobals = async (
	patch: Record<string, unknown>,
	run: () => Promise<void> | void,
) => {
	const previous = new Map<string, PropertyDescriptor | undefined>();
	for (const [key, value] of Object.entries(patch)) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, {
			value,
			configurable: true,
			writable: true,
		});
	}
	try {
		await run();
	} finally {
		for (const [key, desc] of previous) {
			if (desc === undefined) {
				Reflect.deleteProperty(globalThis, key);
			} else {
				Object.defineProperty(globalThis, key, desc);
			}
		}
	}
};

type FakeArea = {
	value: string;
	readOnly: boolean;
	style: Record<string, string>;
	attrs: Record<string, string>;
	focusedOpts: unknown;
	selected: boolean;
	removed: boolean;
	setAttribute: (name: string, value: string) => void;
	focus: (options?: { preventScroll?: boolean }) => void;
	select: () => void;
	remove: () => void;
};

const makeFakeDom = (execResult: boolean) => {
	const mountedTo: { target: string; area: FakeArea }[] = [];
	const body: DomParentLike = {
		isConnected: true,
		append: (node) =>
			mountedTo.push({ target: "body", area: node as FakeArea }),
	};
	const dialog: DomParentLike = {
		isConnected: true,
		append: (node) =>
			mountedTo.push({ target: "dialog", area: node as FakeArea }),
	};
	const doc = {
		body,
		visibilityState: "visible",
		createElement: (): FakeArea => {
			const area: FakeArea = {
				value: "",
				readOnly: false,
				style: {},
				attrs: {},
				focusedOpts: undefined,
				selected: false,
				removed: false,
				setAttribute: (name, value) => {
					area.attrs[name] = value;
				},
				focus: (opts) => {
					area.focusedOpts = opts;
				},
				select: () => {
					area.selected = true;
				},
				remove: () => {
					area.removed = true;
				},
			};
			return area;
		},
		execCommand: (cmd: string) => cmd === "copy" && execResult,
	};
	return { doc, body, dialog, mountedTo };
};

test("D1: hides inline and banner buttons on expected validation errors, shows on system errors and menu", () => {
	const validationFault: DiagnosticFault = {
		kind: "http",
		visibility: "ui-visible",
		faultClass: "expected-validation",
		route: "/api/login",
		method: "POST",
		httpStatus: 401,
		code: "invalid_credentials",
		surfaceMessage: "Bad password",
		primarySlice: "http",
	};
	assert.equal(shouldShowCopyDiagnostics(validationFault, "inline"), false);
	assert.equal(shouldShowCopyDiagnostics(validationFault, "banner"), false);
	assert.equal(shouldShowCopyDiagnostics(validationFault, "menu"), true);

	const workspaceConflictFault = makeSystemFault({
		route: "/api/deliveries/dlv_1/workspaces/wsp_1/sync",
		httpStatus: 409,
		code: "invalid_request",
		primarySlice: "workspaces",
	});
	assert.equal(
		shouldShowCopyDiagnostics(workspaceConflictFault, "inline"),
		true,
	);
	assert.equal(
		shouldShowCopyDiagnostics(workspaceConflictFault, "banner"),
		true,
	);
});

test("clipboard sink tier 1 uses desktop preload IPC and emits redacted <=16KB Format C text", async () => {
	webDiagnostics.clearEvents();
	const capturedCalls: string[] = [];
	const sink = createWebClipboardSink();
	const { redacted } = webDiagnostics.captureSync({
		fault: makeSystemFault({
			surfaceMessage:
				"Failed with pmt_secretTokenValue12345678901234567890123 and Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.abcdef123456",
		}),
	});

	await withGlobals(
		{
			window: {
				isSecureContext: true,
				pupaDesktopDiag: {
					writeClipboardText: async (text: string) => {
						capturedCalls.push(text);
						return { ok: true, bytes: formatTextUtf8Bytes(text) };
					},
				},
			},
			navigator: {
				clipboard: {
					writeText: async () => {
						throw new Error("should not reach navigator.clipboard");
					},
				},
			},
		},
		async () => {
			const res = await sink.emit(redacted);
			assert.equal(res.ok, true);
			if (res.ok) {
				assert.equal(res.method, "desktop-preload");
				assert.ok(res.bytes <= 16_384);
			}
		},
	);

	assert.equal(capturedCalls.length, 1);
	const written = capturedCalls[0] ?? "";
	assert.ok(written.includes("=== PUPA DIAGNOSTIC REPORT v1 ==="));
	assert.deepEqual(findLeakedSecrets(written), []);
});

test("clipboard sink tier 2 uses navigator.clipboard.writeText in secure context", async () => {
	webDiagnostics.clearEvents();
	const sink = createWebClipboardSink();
	const { redacted } = webDiagnostics.captureSync({ fault: makeSystemFault() });
	let written = "";

	await withGlobals(
		{
			window: { isSecureContext: true },
			navigator: {
				clipboard: {
					writeText: async (text: string) => {
						written = text;
					},
				},
			},
		},
		async () => {
			const res = await sink.emit(redacted);
			assert.equal(res.ok, true);
			if (res.ok) {
				assert.equal(res.method, "navigator.clipboard");
				assert.equal(res.bytes, formatTextUtf8Bytes(written));
			}
		},
	);
	assert.ok(written.includes("WorkspaceBlobUnavailableError"));
});

test("clipboard sink tier 3 falls back to closest dialog textarea when writeText is denied or insecure", async () => {
	webDiagnostics.clearEvents();
	const sink = createWebClipboardSink();
	const { redacted } = webDiagnostics.captureSync({ fault: makeSystemFault() });
	const fakeDom = makeFakeDom(true);
	const anchorInDialog: DomElementLike = {
		closest: (selector) => (selector === "dialog" ? fakeDom.dialog : null),
	};

	await withGlobals(
		{
			window: { isSecureContext: true },
			document: fakeDom.doc,
			navigator: {
				clipboard: {
					writeText: async () => {
						throw new Error("NotAllowedError");
					},
				},
			},
		},
		async () => {
			const res = await sink.emit(redacted, { anchorElement: anchorInDialog });
			assert.equal(res.ok, true);
			if (res.ok) {
				assert.equal(res.method, "execCommand");
			}
		},
	);

	assert.equal(fakeDom.mountedTo.length, 1);
	const mount = fakeDom.mountedTo[0];
	assert.ok(mount !== undefined);
	assert.equal(mount.target, "dialog");
	assert.equal(mount.area.readOnly, true);
	assert.deepEqual(mount.area.focusedOpts, { preventScroll: true });
	assert.equal(mount.area.selected, true);
	assert.equal(mount.area.removed, true);
	assert.ok(mount.area.value.includes("=== PUPA DIAGNOSTIC REPORT v1 ==="));
});

test("clipboard sink tier 4 returns fallbackText when every automated path fails", async () => {
	webDiagnostics.clearEvents();
	const fakeDom = makeFakeDom(false);
	const anchorOutsideDialog: DomElementLike = { closest: () => null };

	await withGlobals(
		{
			window: { isSecureContext: false },
			document: fakeDom.doc,
			navigator: {},
		},
		async () => {
			const res = await copyDiagnostics(makeSystemFault(), {
				anchorElement: anchorOutsideDialog,
				includeAsync: false,
			});
			assert.equal(res.ok, false);
			if (!res.ok) {
				assert.equal(res.reason, "clipboard_unavailable");
				assert.ok(
					res.fallbackText?.includes("=== PUPA DIAGNOSTIC REPORT v1 ==="),
				);
				assert.deepEqual(findLeakedSecrets(res.fallbackText ?? ""), []);
			}
		},
	);
	closeManualCopy();
	assert.equal(fakeDom.mountedTo[0]?.target, "body");
});

test("webDiagnostics tracks silent alerts, clears on acknowledge, and builds silent manual fault", async () => {
	webDiagnostics.clearEvents();
	assert.equal(hasUnacknowledgedSilentAlert(), false);

	webDiagnostics.recordEvent({
		level: "info",
		domain: "http",
		event: "http.api_error",
		fields: { code: "invalid_credentials" },
	});
	assert.equal(hasUnacknowledgedSilentAlert(), false);

	webDiagnostics.recordEvent({
		level: "error",
		domain: "ui_render",
		event: "react_error_boundary",
		fields: { visibility: "ui-visible" },
	});
	assert.equal(hasUnacknowledgedSilentAlert(), false);

	const sseTrace = newId.trace();
	webDiagnostics.recordEvent({
		level: "error",
		domain: "sse",
		event: "feed.reconnect_error",
		traceId: sseTrace,
		fields: { lastSeq: 42, failures: 3 },
	});
	assert.equal(hasUnacknowledgedSilentAlert(), true);

	const manual = buildManualDiagnosticFault();
	assert.equal(manual.fault.kind, "sse");
	assert.equal(manual.fault.visibility, "silent");
	assert.equal(manual.fault.code, "reconnect_stalled");
	if (manual.fault.kind === "sse") {
		assert.equal(manual.fault.lastSeq, 42);
	}
	assert.equal(manual.causal?.traceId, sseTrace);

	acknowledgeSilentAlerts();
	assert.equal(hasUnacknowledgedSilentAlert(), false);
	webDiagnostics.clearEvents();
});

test("installGlobalErrorHooks captures window error and unhandledrejection into ring buffer", () => {
	webDiagnostics.clearEvents();
	const handlers = new Map<string, (event: Record<string, unknown>) => void>();
	const fakeTarget = {
		addEventListener: (
			type: string,
			listener: (event: Record<string, unknown>) => void,
		) => {
			handlers.set(type, listener);
		},
		removeEventListener: (
			type: string,
			listener: (event: Record<string, unknown>) => void,
		) => {
			if (handlers.get(type) === listener) handlers.delete(type);
		},
	};

	const uninstall = installGlobalErrorHooks(fakeTarget);
	handlers.get("error")?.({
		message: "Script failure",
		filename: "/assets/app.js",
		lineno: 12,
		colno: 4,
		error: new TypeError("boom"),
	});
	handlers.get("unhandledrejection")?.({
		reason: new Error("async rejection"),
	});

	assert.equal(hasUnacknowledgedSilentAlert(), true);
	const snap = webDiagnostics.captureSync({ fault: makeSystemFault() });
	assert.ok(
		snap.raw.events.some(
			(ev) => ev.domain === "ui_render" && ev.event === "window_error",
		),
	);
	assert.ok(
		snap.raw.events.some(
			(ev) => ev.domain === "ui_render" && ev.event === "unhandled_rejection",
		),
	);

	uninstall();
	assert.equal(handlers.size, 0);
	webDiagnostics.clearEvents();
});

test("ErrorBoundary recovery capture records componentStack and redacts secrets in thrown errors", () => {
	webDiagnostics.clearEvents();
	const thrown = new Error(
		"Render failed with pss_superSecretSessionToken987654321 and /Users/alice/secret",
	);
	const stack = "\n    at BrokenWidget (RoomView.tsx:42)\n    at RoomView";
	const fault = deriveRenderCrashFault(thrown, stack);
	recordRenderCrash(thrown, stack);

	assert.equal(fault.kind, "render_crash");
	assert.equal(fault.code, "react_error_boundary");
	assert.equal(fault.faultClass, "system");
	assert.equal(fault.primarySlice, "ui_render");

	const { redacted } = webDiagnostics.captureSync({ fault });
	const encoded = encodeClipboardMarkdownKv16KB(redacted);
	assert.ok(encoded.includes("react_error_boundary"));
	assert.ok(encoded.includes("BrokenWidget"));
	assert.ok(!encoded.includes("pss_superSecretSessionToken987654321"));
	assert.ok(!encoded.includes("/Users/alice"));
	assert.deepEqual(findLeakedSecrets(encoded), []);
	webDiagnostics.clearEvents();
});

test("scrubRoutePath redacts invite, join, and entry tokens while preserving delivery paths", () => {
	assert.equal(
		scrubRoutePath("/invite/inv_secret1234567890"),
		"/invite/[REDACTED]",
	);
	assert.equal(
		scrubRoutePath("/join/inv_secret1234567890"),
		"/join/[REDACTED]",
	);
	assert.equal(
		scrubRoutePath("/entry/pek_secret1234567890"),
		"/entry/[REDACTED]",
	);
	assert.equal(
		scrubRoutePath("/d/dlv_0123456789abcdef"),
		"/d/dlv_0123456789abcdef",
	);
});

test("desktop async contributor collects diagnostics from preload bridge and respects timeout", async () => {
	webDiagnostics.clearEvents();
	await withGlobals(
		{
			window: {
				isSecureContext: true,
				pupaDesktopDiag: {
					writeClipboardText: async () => ({ ok: true }),
					getDesktopDiagnostics: async () => ({
						shellEnvMode: "failed",
						electronVersion: "45.4.1",
					}),
				},
			},
		},
		async () => {
			const { redacted } = await webDiagnostics.capture({
				fault: makeSystemFault(),
				includeAsync: true,
				asyncTimeoutMs: 200,
			});
			assert.equal(redacted.slices.desktop?.shellEnvMode, "failed");
			assert.equal(redacted.slices.desktop?.electronVersion, "45.4.1");
		},
	);

	await withGlobals(
		{
			window: {
				isSecureContext: true,
				pupaDesktopDiag: {
					writeClipboardText: async () => ({ ok: true }),
					getDesktopDiagnostics: () => new Promise(() => {}),
				},
			},
		},
		async () => {
			const { redacted } = await webDiagnostics.capture({
				fault: makeSystemFault(),
				includeAsync: true,
				asyncTimeoutMs: 25,
			});
			assert.ok(
				redacted.contributorErrors?.some(
					(err) => err.id === "desktop" && err.reason === "timeout",
				),
			);
		},
	);
});

test("webDiagnostics resolves surface as desktop-remote in shared mode, desktop-local in local mode, and web without preload", async () => {
	try {
		await withGlobals({ window: { isSecureContext: true } }, () => {
			setDiagnosticRuntimeMode("shared");
			assert.equal(
				webDiagnostics.captureSync({ fault: makeSystemFault() }).redacted
					.surface,
				"web",
			);
		});

		await withGlobals(
			{
				window: {
					isSecureContext: true,
					pupaDesktopDiag: {
						writeClipboardText: async () => ({ ok: true }),
					},
				},
			},
			() => {
				setDiagnosticRuntimeMode("shared");
				const remote = webDiagnostics.captureSync({ fault: makeSystemFault() });
				assert.equal(remote.redacted.surface, "desktop-remote");
				assert.equal(remote.redacted.runtime.mode, "shared");

				setDiagnosticRuntimeMode("local");
				const local = webDiagnostics.captureSync({ fault: makeSystemFault() });
				assert.equal(local.redacted.surface, "desktop-local");
				assert.equal(local.redacted.runtime.mode, "local");
			},
		);
	} finally {
		setDiagnosticRuntimeMode("shared");
	}
});

test("webDiagnostics forwards captured fault severity context to pupaDesktopDiag.getDesktopDiagnostics", async () => {
	const received: unknown[] = [];
	await withGlobals(
		{
			window: {
				isSecureContext: true,
				pupaDesktopDiag: {
					writeClipboardText: async () => ({ ok: true }),
					getDesktopDiagnostics: async (req?: {
						faultKind?: string;
						httpStatus?: number;
					}) => {
						received.push(req);
						return {
							mode: "this-computer",
							logTailIncluded:
								req?.faultKind === "machine_lease" ||
								(req?.httpStatus ?? 0) >= 500,
						};
					},
				},
			},
		},
		async () => {
			const http503 = await webDiagnostics.capture({
				fault: makeSystemFault(),
				includeAsync: true,
			});
			assert.deepEqual(received[0], { faultKind: "http", httpStatus: 503 });
			assert.equal(http503.redacted.slices.desktop?.logTailIncluded, true);

			const machineLease = await webDiagnostics.capture({
				fault: {
					kind: "machine_lease",
					visibility: "ui-visible",
					faultClass: "system",
					code: "steps_fenced",
					surfaceMessage: "Fenced",
					primarySlice: "machine_runs",
				},
				includeAsync: true,
			});
			assert.deepEqual(received[1], { faultKind: "machine_lease" });
			assert.equal(machineLease.redacted.slices.desktop?.logTailIncluded, true);

			webDiagnostics.clearEvents();
			const silentTrace = newId.trace();
			const silentReq = newId.request();
			recordClientError({
				kind: "api",
				code: "internal",
				message: "Readiness store unavailable",
				httpStatus: 503,
				route: "/api/deliveries/dlv_1/agent-readiness",
				method: "GET",
				traceId: silentTrace,
				requestId: silentReq,
			});
			const manual = buildManualDiagnosticFault();
			assert.equal(manual.fault.kind, "http");
			assert.equal(manual.fault.visibility, "silent");
			if (manual.fault.kind === "http") {
				assert.equal(manual.fault.httpStatus, 503);
				assert.equal(
					manual.fault.route,
					"/api/deliveries/dlv_1/agent-readiness",
				);
			}
			assert.equal(manual.causal?.traceId, silentTrace);
			assert.equal(manual.causal?.requestId, silentReq);

			const menuCapture = await webDiagnostics.capture({
				fault: manual.fault,
				causal: manual.causal,
				includeAsync: true,
			});
			assert.deepEqual(received[2], { faultKind: "http", httpStatus: 503 });
			assert.equal(menuCapture.redacted.slices.desktop?.logTailIncluded, true);
			webDiagnostics.clearEvents();
		},
	);
});

test("resetAccountDiagnostics clears prior account ring, silent alerts, manual copy dialog, and stale-epoch errors", () => {
	resetAccountDiagnostics();
	const staleEpoch = getDiagnosticAccountEpoch();
	const traceA = newId.trace();
	recordClientError(
		{
			kind: "api",
			code: "internal",
			message: "Account A failure",
			httpStatus: 503,
			route: "/api/deliveries/dlv_account_a_secret/agent-readiness",
			method: "GET",
			traceId: traceA,
		},
		undefined,
		staleEpoch,
	);
	openManualCopy("previous account dialog text");
	assert.equal(hasUnacknowledgedSilentAlert(), true);
	assert.equal(buildManualDiagnosticFault().fault.visibility, "silent");

	resetAccountDiagnostics();
	assert.notEqual(getDiagnosticAccountEpoch(), staleEpoch);
	assert.equal(hasUnacknowledgedSilentAlert(), false);
	const manual = buildManualDiagnosticFault();
	assert.equal(manual.fault.visibility, "manual-capture");
	assert.equal(manual.fault.code, "manual_snapshot");

	recordClientError(
		{
			kind: "api",
			code: "internal",
			message: "Late Account A response",
			httpStatus: 503,
			route: "/api/deliveries/dlv_account_a_secret/late",
			method: "GET",
			traceId: traceA,
		},
		undefined,
		staleEpoch,
	);
	const snap = webDiagnostics.captureSync({ fault: manual.fault });
	assert.equal(snap.redacted.events.length, 0);

	recordClientError(
		{
			kind: "api",
			code: "internal",
			message: "Current Account B failure",
			httpStatus: 503,
			route: "/api/deliveries/dlv_account_b/agent-readiness",
			method: "GET",
			traceId: newId.trace(),
		},
		undefined,
		getDiagnosticAccountEpoch(),
	);
	assert.equal(hasUnacknowledgedSilentAlert(), true);
	resetAccountDiagnostics();
});

test("copyDiagnostics cancels stale in-flight exports when the account changes mid-capture or mid-clipboard write", async () => {
	resetAccountDiagnostics();
	let resolveSnapshot: ((v: Record<string, unknown>) => void) | undefined;
	let clipboardWrites = 0;
	let execCalls = 0;

	await withGlobals(
		{
			window: {
				isSecureContext: true,
				pupaDesktopDiag: {
					writeClipboardText: async () => {
						clipboardWrites += 1;
						return { ok: false, reason: "denied" };
					},
					getDesktopDiagnostics: () =>
						new Promise<Record<string, unknown>>((resolve) => {
							resolveSnapshot = resolve;
						}),
				},
			},
			navigator: {
				clipboard: {
					writeText: async () => {
						clipboardWrites += 1;
						throw new Error("denied");
					},
				},
			},
			document: {
				execCommand: () => {
					execCalls += 1;
					return false;
				},
			},
		},
		async () => {
			const pending = copyDiagnostics(
				makeSystemFault({ surfaceMessage: "Account A failure" }),
				{ includeAsync: true, asyncTimeoutMs: 2000 },
			);
			while (resolveSnapshot === undefined) {
				await new Promise((r) => setTimeout(r, 5));
			}
			resetAccountDiagnostics();
			resolveSnapshot({ mode: "this-computer" });

			const res = await pending;
			assert.deepEqual(res, { ok: false, reason: "account_changed" });
			assert.equal(clipboardWrites, 0);
			assert.equal(execCalls, 0);
			assert.equal(getManualCopyText(), null);
		},
	);

	let rejectClipboard: ((err: Error) => void) | undefined;
	await withGlobals(
		{
			window: { isSecureContext: true },
			navigator: {
				clipboard: {
					writeText: () =>
						new Promise<void>((_, reject) => {
							rejectClipboard = reject;
						}),
				},
			},
			document: {
				execCommand: () => {
					execCalls += 1;
					return false;
				},
			},
		},
		async () => {
			const pending = copyDiagnostics(
				makeSystemFault({ surfaceMessage: "Account A clipboard race" }),
				{ includeAsync: false },
			);
			while (rejectClipboard === undefined) {
				await new Promise((r) => setTimeout(r, 5));
			}
			resetAccountDiagnostics();
			rejectClipboard(new Error("denied"));

			const res = await pending;
			assert.deepEqual(res, { ok: false, reason: "account_changed" });
			assert.equal(execCalls, 0);
			assert.equal(getManualCopyText(), null);
		},
	);
	resetAccountDiagnostics();
});
