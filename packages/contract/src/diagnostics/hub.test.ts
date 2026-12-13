import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError, isExpectedValidationError } from "../errors.ts";
import { newId, RequestId, TraceId } from "../ids.ts";
import { encodeCanonicalJson } from "./encode-json.ts";
import { encodeClipboardMarkdownKv16KB } from "./encode-text.ts";
import { createDiagnosticHub } from "./hub.ts";
import { findLeakedSecrets } from "./redact.ts";
import type {
	DiagnosticFault,
	DiagnosticRuntime,
	DiagnosticSink,
} from "./types.ts";

const runtime: DiagnosticRuntime = {
	appVersion: "0.1.6",
	contractWeb: "2.1.0",
	contractMachine: "2.0.0",
	os: "macOS 15.2 (arm64)",
	engine: "Node v26.10.0",
	mode: "local",
};

const sampleFault: DiagnosticFault = {
	kind: "http",
	visibility: "ui-visible",
	faultClass: "system",
	route: "/api/deliveries/dlv_0123456789abcdef/sync",
	method: "POST",
	httpStatus: 503,
	code: "internal",
	surfaceMessage: "HTTP 503 internal",
	primarySlice: "http",
};

test("TraceId, RequestId, ApiError backward compatibility, and D1 expected-validation helper", () => {
	const traceId = newId.trace();
	const requestId = newId.request();
	assert.equal(TraceId.parse(traceId), traceId);
	assert.equal(RequestId.parse(requestId), requestId);
	assert.equal(TraceId.safeParse("trc_bad").success, false);
	assert.equal(RequestId.safeParse("req_bad").success, false);

	const v2Error = ApiError.parse({
		error: { code: "internal", message: "boom" },
	});
	assert.equal(v2Error.error.traceId, undefined);
	assert.equal(v2Error.error.requestId, undefined);

	const v21Error = ApiError.parse({
		error: { code: "internal", message: "boom", traceId, requestId },
	});
	assert.equal(v21Error.error.traceId, traceId);
	assert.equal(v21Error.error.requestId, requestId);

	assert.equal(isExpectedValidationError("invalid_request", 400), true);
	assert.equal(isExpectedValidationError("invalid_request", 422), true);
	assert.equal(isExpectedValidationError("invalid_request"), true);
	assert.equal(isExpectedValidationError("handle_taken", 409), true);
	assert.equal(isExpectedValidationError("email_taken", 409), true);
	assert.equal(isExpectedValidationError("invalid_credentials", 401), true);
	assert.equal(isExpectedValidationError("invite_not_usable", 409), true);
	assert.equal(isExpectedValidationError("setup_done", 409), true);

	assert.equal(isExpectedValidationError("invalid_request", 409), false);
	assert.equal(isExpectedValidationError("invalid_request", 413), false);
	assert.equal(isExpectedValidationError("invalid_request", 500), false);
	assert.equal(isExpectedValidationError("internal", 503), false);
	assert.equal(isExpectedValidationError("too_many_attempts", 429), false);
	assert.equal(isExpectedValidationError("program_not_ready", 409), false);
	assert.equal(isExpectedValidationError("stale_context", 409), false);
	assert.equal(isExpectedValidationError("client_outdated", 426), false);
});

test("DiagnosticHub isolates failing/slow contributors, unsubscribes cleanly, and emits only Redacted bundles", async () => {
	const hub = createDiagnosticHub({
		surface: "web",
		runtime,
		defaultAsyncTimeoutMs: 40,
		clock: () => "2026-12-11T09:00:00.000Z",
	});

	const unsubscribeTemp = hub.registerContributor({
		id: "temp",
		priority: 100,
		collectSync: () => ({ shouldDisappear: true }),
	});
	unsubscribeTemp();
	unsubscribeTemp();

	hub.registerContributor({
		id: "http",
		priority: 90,
		collectSync: () => ({
			route: "/api/session",
			auth: "Bearer pss_secretTokenValue1234567890",
		}),
	});
	hub.registerContributor({
		id: "broken_sync",
		priority: 80,
		collectSync: () => {
			throw new Error("sync boom pmt_secretTokenValue1234567890");
		},
	});
	hub.registerContributor({
		id: "slow_async",
		priority: 70,
		timeoutMs: 25,
		collectAsync: async (signal) =>
			await new Promise<{ late: boolean }>((resolve) => {
				const t = setTimeout(() => resolve({ late: true }), 500);
				signal.addEventListener("abort", () => clearTimeout(t), { once: true });
			}),
	});
	hub.registerContributor({
		id: "fast_async",
		priority: 60,
		collectAsync: async () => ({ tailLines: 12 }),
	});

	hub.recordEvent({
		level: "error",
		domain: "http",
		event: "api.failed",
		fields: { cookie: "pupa_session=pss_secretCookie1234567890" },
	});

	let receivedBytes = 0;
	let receivedText = "";
	const memorySink: DiagnosticSink = {
		id: "memory",
		emit: async (bundle) => {
			receivedText = encodeClipboardMarkdownKv16KB(bundle);
			const json = encodeCanonicalJson(bundle);
			receivedBytes = json.length;
			return { ok: true, method: "memory", bytes: receivedBytes };
		},
	};

	const result = await hub.emit(memorySink, { fault: sampleFault });
	assert.equal(result.ok, true);
	assert.equal(findLeakedSecrets(receivedText).length, 0);
	assert.ok(!receivedText.includes("temp"));
	assert.ok(receivedText.includes("tailLines: 12"));
	assert.ok(receivedText.includes("broken_sync"));
	assert.ok(receivedText.includes("slow_async: timeout"));

	const syncResult = hub.captureSync({ fault: sampleFault });
	assert.equal(syncResult.redacted.slices.fast_async, undefined);
	assert.equal(syncResult.redacted.slices.http?.route, "/api/session");
	assert.equal(
		findLeakedSecrets(JSON.stringify(syncResult.redacted)).length,
		0,
	);
});

test("createDiagnosticHub resolves dynamic surface getter per capture", () => {
	let currentSurface: "desktop-local" | "desktop-remote" = "desktop-local";
	const hub = createDiagnosticHub({
		surface: () => currentSurface,
		runtime: {
			appVersion: "1.0.0",
			contractWeb: "1",
			contractMachine: "1",
			os: "darwin",
			engine: "electron",
			mode: "local",
		},
	});
	assert.equal(
		hub.captureSync({ fault: sampleFault }).redacted.surface,
		"desktop-local",
	);
	currentSurface = "desktop-remote";
	assert.equal(
		hub.captureSync({ fault: sampleFault }).redacted.surface,
		"desktop-remote",
	);
});
