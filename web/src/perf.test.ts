import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	installPerfHandle,
	mark,
	measure,
	type PupaPerfHandle,
	recordPhase,
	resetPerfPhases,
	resetRoomPerf,
	setDetailed,
	setDisabled,
	snapshotPerf,
} from "./perf.ts";

const clearState = () => {
	setDisabled(false);
	setDetailed(false);
	resetRoomPerf();
	performance.clearMarks();
	performance.clearMeasures();
};

test("mark and measure record timestamps and durations in snapshotPerf", (t) => {
	clearState();
	t.after(clearState);

	const boot = mark("pupa:boot");
	const session = mark("pupa:session-ready");
	const duration = measure(
		"pupa:boot-to-session",
		"pupa:boot",
		"pupa:session-ready",
	);

	assert.ok(duration !== undefined);
	assert.equal(duration, Math.max(0, session - boot));

	const openDuration = measure("pupa:since-boot", "pupa:boot");
	assert.ok(openDuration !== undefined && openDuration >= 0);

	assert.equal(
		measure("pupa:missing-start", "pupa:nonexistent", "pupa:boot"),
		undefined,
	);
	assert.equal(
		measure("pupa:missing-end", "pupa:boot", "pupa:nonexistent"),
		undefined,
	);

	const snap = snapshotPerf();
	assert.equal(snap.bootMs, boot);
	assert.equal(snap.marks["pupa:boot"], boot);
	assert.equal(snap.marks["pupa:session-ready"], session);
	assert.equal(snap.measures["pupa:boot-to-session"], duration);
	assert.equal(snap.measures["pupa:missing-start"], undefined);
	assert.equal(snap.measures["pupa:missing-end"], undefined);
	assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap);
});

test("recordPhase aggregates counts, totals, max, and percentiles accurately", (t) => {
	clearState();
	t.after(clearState);

	for (let d = 1; d <= 10; d += 1) {
		const recorded = recordPhase("reduceRoom", 100, 100 + d);
		assert.equal(recorded, d);
	}
	assert.equal(recordPhase("readFeedFrame", 50, 40), 0);

	const snap = snapshotPerf();
	assert.deepEqual(snap.phases.reduceRoom, {
		count: 10,
		totalMs: 55,
		maxMs: 10,
		p50Ms: 5,
		p95Ms: 10,
	});
	assert.deepEqual(snap.phases.readFeedFrame, {
		count: 1,
		totalMs: 0,
		maxMs: 0,
		p50Ms: 0,
		p95Ms: 0,
	});
	assert.deepEqual(snap.phases.feedFlush, {
		count: 0,
		totalMs: 0,
		maxMs: 0,
		p50Ms: 0,
		p95Ms: 0,
	});
});

test("ring buffer caps retained samples at 256 while preserving count, totalMs, and maxMs", (t) => {
	clearState();
	t.after(clearState);

	for (let i = 1; i <= 1000; i += 1) {
		recordPhase("feedFlush", 0, i);
	}

	const snap = snapshotPerf();
	assert.deepEqual(snap.phases.feedFlush, {
		count: 1000,
		totalMs: 500_500,
		maxMs: 1000,
		p50Ms: 872,
		p95Ms: 988,
	});

	const retainedMeasures = performance.getEntriesByName("pupa:phase:feedFlush");
	assert.ok(retainedMeasures.length <= 256);

	resetPerfPhases();
	recordPhase("timelineLayout", 0, 5000);
	for (let i = 1; i <= 300; i += 1) {
		recordPhase("timelineLayout", 0, i);
	}
	const afterSpike = snapshotPerf().phases.timelineLayout;
	assert.equal(afterSpike.count, 301);
	assert.equal(afterSpike.maxMs, 5000);
	assert.equal(afterSpike.totalMs, 5000 + (300 * 301) / 2);
	assert.equal(afterSpike.p50Ms, 172);
	assert.equal(afterSpike.p95Ms, 288);
});

test("phase measure emission respects 0.5ms threshold and setDetailed toggle", (t) => {
	clearState();
	t.after(clearState);

	recordPhase("reactCommit", 10, 10.2);
	assert.equal(
		performance.getEntriesByName("pupa:phase:reactCommit").length,
		0,
	);

	recordPhase("reactCommit", 10, 10.5);
	assert.equal(
		performance.getEntriesByName("pupa:phase:reactCommit").length,
		1,
	);

	setDetailed(true);
	recordPhase("reactCommit", 10, 10.1);
	assert.equal(
		performance.getEntriesByName("pupa:phase:reactCommit").length,
		2,
	);
});

test("resetPerfPhases clears phases and resetRoomPerf clears room marks while keeping boot marks", (t) => {
	clearState();
	t.after(clearState);

	mark("pupa:boot");
	mark("pupa:session-ready");
	mark("pupa:deliveries-ready");
	measure("pupa:boot-to-session", "pupa:boot", "pupa:session-ready");
	measure(
		"pupa:session-to-deliveries",
		"pupa:session-ready",
		"pupa:deliveries-ready",
	);
	mark("pupa:room-open");
	mark("pupa:feed-open");
	measure("pupa:room-open-to-feed", "pupa:room-open", "pupa:feed-open");
	recordPhase("feedFlush", 0, 4);

	resetPerfPhases();
	const afterPhaseReset = snapshotPerf();
	assert.equal(afterPhaseReset.phases.feedFlush.count, 0);
	assert.ok(afterPhaseReset.marks["pupa:room-open"] !== undefined);

	recordPhase("feedFlush", 0, 6);
	resetRoomPerf();
	const afterRoomReset = snapshotPerf();
	assert.equal(afterRoomReset.phases.feedFlush.count, 0);
	assert.ok(afterRoomReset.marks["pupa:boot"] !== undefined);
	assert.ok(afterRoomReset.marks["pupa:session-ready"] !== undefined);
	assert.ok(afterRoomReset.marks["pupa:deliveries-ready"] !== undefined);
	assert.ok(afterRoomReset.measures["pupa:boot-to-session"] !== undefined);
	assert.ok(
		afterRoomReset.measures["pupa:session-to-deliveries"] !== undefined,
	);
	assert.equal(afterRoomReset.marks["pupa:room-open"], undefined);
	assert.equal(afterRoomReset.marks["pupa:feed-open"], undefined);
	assert.equal(afterRoomReset.measures["pupa:room-open-to-feed"], undefined);
	assert.equal(performance.getEntriesByName("pupa:room-open").length, 0);
	assert.equal(
		performance.getEntriesByName("pupa:room-open-to-feed").length,
		0,
	);
});

test("setDisabled(true) skips marks, measures, and phase recording", (t) => {
	clearState();
	t.after(clearState);

	mark("pupa:boot");
	setDisabled(true);

	assert.equal(mark("pupa:disabled-mark"), 0);
	assert.equal(measure("pupa:disabled-measure", "pupa:boot"), undefined);
	assert.equal(recordPhase("readFeedFrame", 0, 12), 0);

	const snap = snapshotPerf();
	assert.equal(snap.marks["pupa:disabled-mark"], undefined);
	assert.equal(snap.measures["pupa:disabled-measure"], undefined);
	assert.equal(snap.phases.readFeedFrame.count, 0);
	assert.equal(performance.getEntriesByName("pupa:disabled-mark").length, 0);
	assert.equal(performance.getEntriesByName("pupa:disabled-measure").length, 0);
	assert.equal(
		performance.getEntriesByName("pupa:phase:readFeedFrame").length,
		0,
	);
});

test("installPerfHandle exposes typed control methods on globalThis.__pupaPerf", (t) => {
	clearState();
	const g = globalThis as typeof globalThis & { __pupaPerf?: PupaPerfHandle };
	const previous = g.__pupaPerf;
	t.after(() => {
		clearState();
		if (previous === undefined) delete g.__pupaPerf;
		else g.__pupaPerf = previous;
	});

	const handle = installPerfHandle();
	assert.equal(g.__pupaPerf, handle);

	recordPhase("reduceRoom", 0, 3);
	assert.equal(handle.snapshot().phases.reduceRoom.count, 1);

	handle.reset();
	assert.equal(handle.snapshot().phases.reduceRoom.count, 0);

	handle.setDisabled(true);
	recordPhase("reduceRoom", 0, 3);
	assert.equal(handle.snapshot().phases.reduceRoom.count, 0);
});

test("handles environments missing performance.mark and performance.measure", (t) => {
	clearState();
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, "performance");
	let clock = 100;
	Object.defineProperty(globalThis, "performance", {
		configurable: true,
		writable: true,
		value: { now: () => (clock += 5) },
	});
	t.after(() => {
		if (descriptor !== undefined) {
			Object.defineProperty(globalThis, "performance", descriptor);
		}
		clearState();
	});

	const a = mark("pupa:room-open");
	const b = mark("pupa:feed-open");
	assert.equal(a, 105);
	assert.equal(b, 110);
	assert.equal(
		measure("pupa:room-open-to-feed", "pupa:room-open", "pupa:feed-open"),
		5,
	);
	assert.equal(recordPhase("feedFlush", 100, 104), 4);
	assert.equal(snapshotPerf().phases.feedFlush.count, 1);
	resetRoomPerf();
	assert.equal(snapshotPerf().phases.feedFlush.count, 0);
});

test("web telemetry stays strictly local with zero outbound network calls", () => {
	const source = readFileSync(new URL("./perf.ts", import.meta.url), "utf8");
	assert.doesNotMatch(
		source,
		/\b(fetch|sendBeacon|XMLHttpRequest|WebSocket|EventSource)\b/,
	);
});
