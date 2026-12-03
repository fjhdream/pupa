import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	analyzeChromeTraceEvents,
	diffLeakedProcesses,
	measureWebBundle,
	parseServerTiming,
} from "./bench-collect.ts";

test("parseServerTiming parses RFC 7231 durations and quoted descriptions", () => {
	const parsed = parseServerTiming(
		'auth;dur=0.45, seat;dur=1.10, replay_db;desc="n=240";dur=18.25, total;dur=21.00',
	);
	assert.deepEqual(parsed, {
		auth: { durMs: 0.45 },
		seat: { durMs: 1.1 },
		replay_db: { durMs: 18.25, desc: "n=240" },
		total: { durMs: 21 },
	});
	assert.deepEqual(parseServerTiming(null), {});
});

test("analyzeChromeTraceEvents counts processes, layouts, and forced reflows inside rAF", () => {
	const summary = analyzeChromeTraceEvents([
		{ ph: "M", pid: 10, name: "process_name", args: { name: "Browser" } },
		{ ph: "M", pid: 20, name: "process_name", args: { name: "Renderer" } },
		{
			ph: "X",
			pid: 20,
			tid: 1,
			ts: 1000,
			dur: 20000,
			name: "FireAnimationFrame",
			cat: "devtools.timeline",
		},
		{
			ph: "X",
			pid: 20,
			tid: 1,
			ts: 5000,
			dur: 4000,
			name: "Layout",
			cat: "devtools.timeline",
		},
		{
			ph: "X",
			pid: 20,
			tid: 1,
			ts: 30000,
			dur: 2000,
			name: "Layout",
			cat: "devtools.timeline",
		},
		{
			ph: "X",
			pid: 20,
			tid: 1,
			ts: 25000,
			dur: 1500,
			name: "UpdateLayoutTree",
			cat: "devtools.timeline",
		},
		{
			ph: "R",
			pid: 20,
			tid: 1,
			ts: 6000,
			name: "pupa:phase:reduceRoom",
			cat: "blink.user_timing",
		},
	]);
	assert.deepEqual(summary.processNames, ["Browser", "Renderer"]);
	assert.equal(summary.layoutCount, 2);
	assert.equal(summary.forcedReflowCount, 1);
	assert.equal(summary.layoutMs, 6);
	assert.equal(summary.recalcStyleCount, 1);
	assert.equal(summary.recalcStyleMs, 1.5);
	assert.equal(summary.rafFireCount, 1);
	assert.equal(summary.rafFireMs, 20);
	assert.equal(summary.userTimingCount, 1);
});

test("measureWebBundle computes raw and gzipped JS/CSS sizes and fails when index.html is missing", () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-bundle-test-"));
	try {
		assert.throws(() => measureWebBundle(dir), /Missing production web build/);
		mkdirSync(join(dir, "assets"), { recursive: true });
		writeFileSync(join(dir, "index.html"), "<html></html>");
		writeFileSync(
			join(dir, "assets", "index-abc.js"),
			"console.log('pupa');".repeat(50),
		);
		writeFileSync(
			join(dir, "assets", "index-abc.css"),
			"body{color:black}".repeat(20),
		);
		const summary = measureWebBundle(dir);
		assert.equal(summary.files.length, 3);
		assert.equal(summary.jsBytes, 1000);
		assert.equal(summary.cssBytes, 340);
		assert.ok(summary.jsGzipBytes > 0 && summary.jsGzipBytes < summary.jsBytes);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("diffLeakedProcesses reports only newly spawned processes and sanitizes tokens", () => {
	const before = new Map([[100, "postgres -D /tmp/pupa-postgres-old"]]);
	const after = new Map([
		[100, "postgres -D /tmp/pupa-postgres-old"],
		[
			200,
			"node scripts/pupa-ctl/bench-server-entry.ts --key=pek_secretToken1234567890",
		],
	]);
	const leaked = diffLeakedProcesses(before, after);
	assert.equal(leaked.length, 1);
	assert.match(leaked[0] ?? "", /pid=200/);
	assert.doesNotMatch(leaked[0] ?? "", /pek_secretToken/);
});
