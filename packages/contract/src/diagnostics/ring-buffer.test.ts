import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "../ids.ts";
import { createDiagnosticRingBuffer } from "./ring-buffer.ts";

test("dual-tier isolation preserves alerts during a routine info storm", () => {
	let clockMs = 1_000;
	const ring = createDiagnosticRingBuffer({
		alertCapacity: 8,
		routineCapacity: 16,
		rateWindowMs: 1_000,
		now: () => clockMs,
		clock: () => new Date(1_765_440_000_000 + clockMs).toISOString(),
	});

	ring.record({
		level: "warn",
		domain: "sse",
		event: "feed.frame_unrecognized",
		fields: { seq: 842 },
	});
	clockMs += 50;
	ring.record({
		level: "error",
		domain: "http",
		event: "image.transfer_put_failed",
		fields: { status: 503, s3Code: "SlowDown" },
	});

	for (let i = 0; i < 200; i += 1) {
		clockMs += 1_500;
		ring.record({
			level: "info",
			domain: "room",
			event: `activity_${i % 25}`,
			fields: { seq: i },
		});
	}

	const snap = ring.snapshot();
	const alerts = snap.filter((ev) => ev.level !== "info");
	const infos = snap.filter((ev) => ev.level === "info");

	assert.equal(alerts.length, 2);
	assert.equal(alerts[0]?.event, "feed.frame_unrecognized");
	assert.equal(alerts[1]?.event, "image.transfer_put_failed");
	assert.equal(infos.length, 16);
	assert.equal(infos[0]?.fields.seq, 184);
	assert.equal(infos[15]?.fields.seq, 199);

	const stats = ring.stats();
	assert.equal(stats.alertCapacity, 8);
	assert.equal(stats.routineCapacity, 16);
	assert.equal(stats.totalRecorded, 202);
	assert.equal(stats.droppedByOverflow, 184);
	assert.equal(stats.collapsedByRateLimit, 0);
});

test("burst collapsing merges identical (level, domain, event) within rateWindowMs and splits after window", () => {
	let clockMs = 10_000;
	const traceA = newId.trace();
	const traceB = newId.trace();
	const ring = createDiagnosticRingBuffer({
		alertCapacity: 16,
		routineCapacity: 16,
		rateWindowMs: 1_000,
		now: () => clockMs,
	});

	ring.record({
		level: "info",
		domain: "sse",
		event: "heartbeat",
		traceId: traceA,
		fields: { n: 1 },
	});
	clockMs += 200;
	ring.record({
		level: "info",
		domain: "sse",
		event: "heartbeat",
		fields: { n: 2 },
	});
	clockMs += 300;
	ring.record({
		level: "info",
		domain: "sse",
		event: "heartbeat",
		traceId: traceB,
		fields: { n: 3 },
	});
	ring.record({
		level: "warn",
		domain: "sse",
		event: "heartbeat",
		fields: { n: 4 },
	});
	clockMs += 500;
	ring.record({
		level: "info",
		domain: "sse",
		event: "heartbeat",
		fields: { n: 5 },
	});

	const snap = ring.snapshot();
	assert.equal(snap.length, 3);
	assert.equal(snap[0]?.level, "info");
	assert.equal(snap[0]?.repeatCount, 3);
	assert.equal(snap[0]?.traceId, traceB);
	assert.equal(snap[0]?.fields.n, 3);
	assert.equal(snap[1]?.level, "warn");
	assert.equal(snap[1]?.repeatCount, undefined);
	assert.equal(snap[2]?.level, "info");
	assert.equal(snap[2]?.repeatCount, undefined);
	assert.equal(snap[2]?.fields.n, 5);

	const stats = ring.stats();
	assert.equal(stats.totalRecorded, 5);
	assert.equal(stats.collapsedByRateLimit, 2);
	assert.equal(stats.droppedByOverflow, 0);
});

test("alert ring enforces alertCapacity and evicts oldest alerts", () => {
	let clockMs = 0;
	const ring = createDiagnosticRingBuffer({
		alertCapacity: 3,
		routineCapacity: 4,
		rateWindowMs: 0,
		now: () => {
			clockMs += 10;
			return clockMs;
		},
	});

	for (let i = 0; i < 6; i += 1) {
		ring.record({
			level: "error",
			domain: "machine",
			event: `err_${i}`,
			fields: { i },
		});
	}

	const snap = ring.snapshot();
	assert.deepEqual(
		snap.map((ev) => ev.event),
		["err_3", "err_4", "err_5"],
	);
	assert.equal(ring.stats().droppedByOverflow, 3);
});

test("latestSilentAlert skips ui-visible alerts and respects withinMs window", () => {
	let clockMs = 1_000;
	const ring = createDiagnosticRingBuffer({
		now: () => clockMs,
	});

	assert.equal(ring.latestSilentAlert(), undefined);

	ring.record({
		level: "info",
		domain: "room",
		event: "routine",
	});
	assert.equal(ring.latestSilentAlert(), undefined);

	ring.record({
		level: "warn",
		domain: "sse",
		event: "reconnect_stalled",
		fields: { visibility: "silent", attempt: 3 },
	});
	clockMs += 1_000;
	ring.record({
		level: "error",
		domain: "http",
		event: "form_submit_failed",
		fields: { visibility: "ui-visible", status: 500 },
	});

	const silent = ring.latestSilentAlert(60_000);
	assert.equal(silent?.event, "reconnect_stalled");

	clockMs += 100_000;
	assert.equal(ring.latestSilentAlert(60_000), undefined);
	assert.equal(ring.latestSilentAlert(200_000)?.event, "reconnect_stalled");
});

test("collapsed alert updates latestSilentAlert, chronological snapshot, and eviction order", () => {
	let clockMs = 0;
	const ring = createDiagnosticRingBuffer({
		alertCapacity: 2,
		routineCapacity: 4,
		rateWindowMs: 1_000,
		now: () => clockMs,
	});

	ring.record({
		level: "warn",
		domain: "sse",
		event: "alert_a",
		fields: { visibility: "silent", step: 1 },
	});
	clockMs = 100;
	ring.record({
		level: "warn",
		domain: "sse",
		event: "alert_b",
		fields: { visibility: "silent", step: 2 },
	});
	clockMs = 200;
	ring.record({
		level: "warn",
		domain: "sse",
		event: "alert_a",
		fields: { visibility: "silent", step: 3 },
	});

	const latest = ring.latestSilentAlert();
	assert.equal(latest?.event, "alert_a");
	assert.equal(latest?.monoMs, 200);
	assert.equal(latest?.repeatCount, 2);

	const snapBeforeEvict = ring.snapshot();
	assert.deepEqual(
		snapBeforeEvict.map((ev) => [ev.event, ev.monoMs, ev.repeatCount]),
		[
			["alert_b", 100, undefined],
			["alert_a", 200, 2],
		],
	);

	clockMs = 300;
	ring.record({
		level: "error",
		domain: "http",
		event: "alert_c",
		fields: { visibility: "ui-visible", step: 4 },
	});

	const snapAfterEvict = ring.snapshot();
	assert.deepEqual(
		snapAfterEvict.map((ev) => ev.event),
		["alert_a", "alert_c"],
	);
	assert.equal(ring.latestSilentAlert()?.event, "alert_a");
});

test("latestSilentAlert selects greatest monoMs and breaks ties by newer record", () => {
	const ring = createDiagnosticRingBuffer({
		alertCapacity: 4,
		rateWindowMs: 0,
		now: () => 1_000,
	});

	ring.record({
		level: "warn",
		domain: "sse",
		event: "later_timestamp",
		monoMs: 900,
		fields: { visibility: "silent" },
	});
	ring.record({
		level: "warn",
		domain: "sse",
		event: "earlier_timestamp",
		monoMs: 800,
		fields: { visibility: "silent" },
	});
	assert.equal(ring.latestSilentAlert()?.event, "later_timestamp");

	ring.record({
		level: "warn",
		domain: "sse",
		event: "tie_winner",
		monoMs: 900,
		fields: { visibility: "silent" },
	});
	assert.equal(ring.latestSilentAlert()?.event, "tie_winner");
});

test("clear empties rings and resets counters while preserving capacity", () => {
	const ring = createDiagnosticRingBuffer({
		alertCapacity: 4,
		routineCapacity: 8,
		rateWindowMs: 1_000,
		now: () => 500,
	});

	ring.record({ level: "error", domain: "http", event: "fail" });
	ring.record({ level: "error", domain: "http", event: "fail" });
	ring.record({ level: "info", domain: "room", event: "tick" });

	ring.clear();

	assert.deepEqual(ring.snapshot(), []);
	assert.equal(ring.latestSilentAlert(), undefined);
	assert.deepEqual(ring.stats(), {
		alertCapacity: 4,
		routineCapacity: 8,
		totalRecorded: 0,
		droppedByOverflow: 0,
		collapsedByRateLimit: 0,
	});
});
