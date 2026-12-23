import assert from "node:assert/strict";
import { test } from "node:test";
import { cpuMsOf } from "../cpu-time.ts";
import { newId } from "../ids.ts";
import { encodeCanonicalJson } from "./encode-json.ts";
import { encodeClipboardMarkdownKv16KB } from "./encode-text.ts";
import { formatTextUtf8Bytes, redactDiagnosticBundle } from "./redact.ts";
import type { DiagnosticBundle, DiagnosticEventRecord } from "./types.ts";

const makeNoiseStack = (appFrames: string[], fillerCount = 150): string => {
	const filler = Array.from(
		{ length: fillerCount },
		(_, i) =>
			`    at internalDispatch_${i} (/app/node_modules/hono/dist/compose-${i % 7}.js:${100 + i}:12)`,
	);
	return [...appFrames, ...filler].join("\n");
};

const makeLargeBundle = (
	overrides?: Partial<DiagnosticBundle>,
): DiagnosticBundle => {
	const baseMono = 100_000;
	const events: DiagnosticEventRecord[] = [];
	for (let i = 0; i < 60; i += 1) {
		events.push({
			at: `2026-12-11T08:00:${String(i % 60).padStart(2, "0")}.000Z`,
			monoMs: baseMono - 95_000 + i * 1_000,
			level: "info",
			domain: "session_pre",
			event: "session.tick",
			fields: {
				idx: i,
				detail: `routine_pre_event_padding_payload_${i}_中文日志片段`,
			},
		});
	}
	events.push({
		at: "2026-12-11T08:04:51.580Z",
		monoMs: baseMono - 20_830,
		level: "error",
		domain: "http",
		event: "image.transfer_put_failed",
		fields: {
			stage: "s3_direct_put",
			status: 503,
			s3Code: "SlowDown",
			s3RequestId: "AMZ98123F1",
		},
	});
	for (let i = 0; i < 160; i += 1) {
		events.push({
			at: `2026-12-11T08:05:${String(i % 60).padStart(2, "0")}.000Z`,
			monoMs: baseMono - 20_000 + i * 120,
			level: "info",
			domain: "room",
			event: "room.activity",
			fields: {
				idx: i,
				detail: `routine_storm_payload_${i}_同步状态心跳数据_${"x".repeat(48)}`,
			},
		});
	}
	events.push({
		at: "2026-12-11T08:05:12.400Z",
		monoMs: baseMono,
		level: "warn",
		domain: "http",
		event: "api.request.retry_exhausted",
		repeatCount: 4,
		fields: { route: "completeImageUpload", status: 503 },
	});

	const err = new Error("HTTP 503 internal");
	err.name = "ApiClientError";
	err.stack = makeNoiseStack([
		"ApiClientError: HTTP 503 internal",
		"    at uploadImage (web/src/api.ts:371:14)",
		"    at completeImageUpload (src/server/modules/rooms/routes/deliveries.ts:712:11)",
	]);

	return {
		schemaVersion: "1.0",
		generatedAt: "2026-12-11T08:05:12.410Z",
		redactionVersion: "pupa.redacted.v1",
		surface: "web",
		runtime: {
			appVersion: "0.1.6",
			contractWeb: "2.1.0",
			contractMachine: "2.0.0",
			serverContract: "2.1.0",
			contractSkew: "ok",
			os: "macOS 15.2 (arm64)",
			engine: "Chrome 158",
		},
		causal: {
			traceId: newId.trace(),
			requestId: newId.request(),
			deliveryId: newId.delivery(),
		},
		fault: {
			kind: "http",
			visibility: "ui-visible",
			faultClass: "system",
			route: "/api/deliveries/dlv_0123456789abcdef/images/complete",
			method: "POST",
			httpStatus: 503,
			code: "internal",
			uiMessageShown: "Pupa 服务出错了，请稍后重试。",
			surfaceMessage: "POST /images/complete failed with HTTP 503 internal",
			primarySlice: "http",
			error: err,
		},
		slices: {
			aaa_noise: {
				summary: "噪音切片 ".repeat(300),
				count: 99,
			},
			http: {
				claimCheckStage: "complete_after_transfer",
				serverErrorClass: "WorkspaceBlobUnavailableError",
				blobSha256: "9b71d224bd62f378",
			},
			zzz_secondary: {
				activeRuns: 2,
			},
		},
		ringStats: {
			alertCapacity: 64,
			routineCapacity: 192,
			totalRecorded: 420,
			droppedByOverflow: 198,
			collapsedByRateLimit: 12,
		},
		events,
		contributorErrors: [{ id: "desktop_log", reason: "timeout" }],
		...overrides,
	};
};

test("encodeClipboardMarkdownKv16KB enforces <= 16384 UTF-8 bytes, primary-slice-first, app frames, and severity-pinned alerts", () => {
	const raw = makeLargeBundle();
	const redacted = redactDiagnosticBundle(raw);
	const output = encodeClipboardMarkdownKv16KB(redacted);

	assert.ok(formatTextUtf8Bytes(output) <= 16_384);
	assert.ok(!output.includes("\uFFFD"));

	const primaryIdx = output.indexOf("[slice:http PRIMARY]");
	const secondaryIdx = output.indexOf("[slice:aaa_noise]");
	assert.ok(primaryIdx > 0, "primary slice must be present");
	assert.ok(
		secondaryIdx === -1 || primaryIdx < secondaryIdx,
		"primary slice must precede secondary slices",
	);
	assert.ok(output.includes("WorkspaceBlobUnavailableError"));
	assert.ok(output.includes("web/src/api.ts:371:14"));
	assert.ok(!output.includes("/node_modules/hono/"));
	assert.ok(output.includes("image.transfer_put_failed"));
	assert.ok(output.includes("AMZ98123F1"));
	assert.ok(output.includes("api.request.retry_exhausted (x4)"));
	assert.ok(output.includes("desktop_log: timeout"));
	assert.ok(output.includes("alerts=2/2"));
	assert.ok(output.includes("--- END PUPA DIAGNOSTIC |"));
});

test("encodeClipboardMarkdownKv16KB preserves valid UTF-8 on CJK and emoji multi-byte boundaries", () => {
	const raw = makeLargeBundle({
		slices: {
			http: {
				cjkBlob: "工作区同步失败诊断上下文🚀".repeat(500),
			},
		},
	});
	const redacted = redactDiagnosticBundle(raw);

	for (const budget of [501, 1_023, 2_049, 4_095, 16_384]) {
		const out = encodeClipboardMarkdownKv16KB(redacted, { maxBytes: budget });
		assert.ok(
			formatTextUtf8Bytes(out) <= budget,
			`expected <= ${budget} bytes, got ${formatTextUtf8Bytes(out)}`,
		);
		assert.ok(!out.includes("\uFFFD"), `broken UTF-8 at budget ${budget}`);
	}
});

test("encodeCanonicalJson emits valid JSON and binary-search trims routine info before alerts under maxBytes", () => {
	const raw = makeLargeBundle();
	const redacted = redactDiagnosticBundle(raw);

	const fullJson = encodeCanonicalJson(redacted);
	const fullParsed = JSON.parse(fullJson) as DiagnosticBundle;
	assert.equal(fullParsed.events.length, raw.events.length);
	assert.equal(fullParsed.causal.traceId, raw.causal.traceId);

	const capped = encodeCanonicalJson(redacted, { maxBytes: 8_192 });
	assert.ok(formatTextUtf8Bytes(capped) <= 8_192);
	const cappedParsed = JSON.parse(capped) as DiagnosticBundle & {
		omittedByBudget?: {
			keptAlerts: number;
			omittedAlerts: number;
			keptInfo: number;
			omittedInfo: number;
		};
	};
	assert.equal(cappedParsed.omittedByBudget?.keptAlerts, 2);
	assert.equal(cappedParsed.omittedByBudget?.omittedAlerts, 0);
	assert.ok((cappedParsed.omittedByBudget?.omittedInfo ?? 0) > 0);
	assert.ok(
		cappedParsed.events.some((ev) => ev.event === "image.transfer_put_failed"),
	);
	assert.ok(
		cappedParsed.events.some(
			(ev) => ev.event === "api.request.retry_exhausted",
		),
	);
});

test("redactDiagnosticBundle + encodeClipboardMarkdownKv16KB stays fast on 64KB+ bundles", (t) => {
	const raw = makeLargeBundle();
	const json = JSON.stringify(raw);
	function encode() {
		return encodeClipboardMarkdownKv16KB(redactDiagnosticBundle(raw));
	}
	function makeRoundTrips() {
		for (let i = 0; i < 20; i += 1) {
			JSON.stringify(JSON.parse(json));
		}
	}
	assert.ok(formatTextUtf8Bytes(encode()) <= 16_384);

	// A slow computer is slow at JSON too, so the limit is the same on all.
	// The fastest of a few tries has the least noise in it.
	const encodes: number[] = [];
	const roundTrips: number[] = [];
	for (let attempt = 0; attempt < 5; attempt += 1) {
		encodes.push(cpuMsOf(encode));
		roundTrips.push(cpuMsOf(makeRoundTrips) / 20);
	}
	const cost = Math.min(...encodes) / Math.min(...roundTrips);
	const report = `costs as much as ${cost.toFixed(0)} JSON round trips`;
	t.diagnostic(report);
	assert.ok(cost < 120, report);
});
