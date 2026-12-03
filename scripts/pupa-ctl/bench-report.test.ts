import assert from "node:assert/strict";
import { test } from "node:test";
import { fixturePresets } from "./bench-fixtures.ts";
import {
	BaselineReport,
	compareBaselines,
	evaluateSlo,
	formatBaselineMarkdown,
	formatDiffMarkdown,
	type MetricSummary,
	sanitizeBaselineReport,
	summarizeSamples,
} from "./bench-report.ts";
import { findLeakedSecrets } from "./sanitize.ts";

const makeReport = (
	label: string,
	metrics: Record<string, MetricSummary>,
	overrides?: Partial<BaselineReport>,
): BaselineReport =>
	BaselineReport.parse({
		schemaVersion: 1,
		label,
		createdAt: "2026-12-03T00:00:00.000Z",
		git: { sha: "abc1234", branch: "main", dirty: false },
		host: {
			platform: "darwin",
			arch: "arm64",
			cpus: 10,
			loadAvg: [1.1, 1.2, 1.3],
			nodeVersion: "v24.0.0",
			electronVersion: "45.4.1",
		},
		profile: fixturePresets.standard,
		rounds: 5,
		metrics,
		units: {
			"web.cold.room_open_to_rendered_ms": "ms",
			"web.cold.server_replay_db_ms": "ms",
			"web.stream.raf_p95_ms": "ms",
		},
		rawRounds: [],
		artifacts: [],
		checks: {
			prodBuildVerified: true,
			errors: [],
			residualProcesses: [],
			secretLeaks: [],
		},
		...overrides,
	});

test("summarizeSamples computes exact median, p95, spread, and relative spread", () => {
	const odd = summarizeSamples([30, 10, 20]);
	assert.equal(odd.n, 3);
	assert.equal(odd.min, 10);
	assert.equal(odd.p50, 20);
	assert.equal(odd.max, 30);
	assert.equal(odd.spread, 20);
	assert.equal(odd.relSpreadPct, 100);
	assert.ok(Math.abs(odd.p95 - 29) < 1e-9);

	const even = summarizeSamples([40, 10, 30, 20]);
	assert.equal(even.n, 4);
	assert.equal(even.p50, 25);
	assert.equal(even.min, 10);
	assert.equal(even.max, 40);
	assert.equal(even.spread, 30);
	assert.equal(even.relSpreadPct, 120);

	const empty = summarizeSamples([]);
	assert.deepEqual(empty, {
		n: 0,
		min: 0,
		p50: 0,
		p95: 0,
		max: 0,
		spread: 0,
		relSpreadPct: 0,
	});
});

test("compareBaselines classifies regressions, improvements, and suppresses overlapping noise", () => {
	const before = makeReport("before", {
		"web.cold.room_open_to_rendered_ms": summarizeSamples([
			100, 102, 104, 105, 106,
		]),
		"web.cold.server_replay_db_ms": summarizeSamples([40, 41, 42, 43, 44]),
		"web.stream.raf_p95_ms": summarizeSamples([28, 30, 31, 32, 33]),
		"web.stream.noisy_ms": summarizeSamples([50, 58, 62, 68, 72]),
		"web.only_before_ms": summarizeSamples([10, 11, 12]),
	});
	const after = makeReport("after", {
		"web.cold.room_open_to_rendered_ms": summarizeSamples([
			140, 144, 145, 148, 150,
		]),
		"web.cold.server_replay_db_ms": summarizeSamples([74, 75, 76, 77, 78]),
		"web.stream.raf_p95_ms": summarizeSamples([15, 16, 17, 18, 19]),
		"web.stream.noisy_ms": summarizeSamples([54, 62, 67, 71, 76]),
		"web.only_after_ms": summarizeSamples([20, 21, 22]),
	});

	const diff = compareBaselines(before, after);

	assert.equal(diff.profileMismatch, false);
	assert.equal(diff.counts.regressed, 2);
	assert.equal(diff.counts.improved, 1);
	assert.equal(diff.counts.withinNoise, 1);
	assert.deepEqual(diff.onlyInBefore, ["web.only_before_ms"]);
	assert.deepEqual(diff.onlyInAfter, ["web.only_after_ms"]);

	const byMetric = new Map(diff.metrics.map((entry) => [entry.metric, entry]));
	assert.equal(
		byMetric.get("web.cold.room_open_to_rendered_ms")?.verdict,
		"regressed",
	);
	assert.equal(
		byMetric.get("web.cold.room_open_to_rendered_ms")?.rangesOverlap,
		false,
	);
	assert.equal(byMetric.get("web.stream.raf_p95_ms")?.verdict, "improved");
	assert.equal(byMetric.get("web.stream.noisy_ms")?.verdict, "within-noise");
	assert.equal(byMetric.get("web.stream.noisy_ms")?.rangesOverlap, true);

	assert.equal(diff.topRegressions[0]?.metric, "web.cold.server_replay_db_ms");
	assert.equal(diff.topImprovements[0]?.metric, "web.stream.raf_p95_ms");

	const coldStage = diff.stageAttribution.find(
		(entry) => entry.group === "web.cold",
	);
	assert.ok(coldStage !== undefined);
	assert.equal(coldStage.totalMetric, "web.cold.room_open_to_rendered_ms");
	assert.equal(
		coldStage.contributors[0]?.metric,
		"web.cold.server_replay_db_ms",
	);
	assert.ok(
		(coldStage.contributors[0]?.shareOfTotalDeltaPct ?? 0) > 80,
		"server replay DB delta should account for >80% of room open delta",
	);
});

test("formatBaselineMarkdown and formatDiffMarkdown render structured Markdown without leaking secrets", () => {
	const leakyReport = makeReport(
		"before pss_secretTokenValue1234",
		{
			"web.cold.room_open_to_rendered_ms": summarizeSamples([100, 102, 104]),
			"web.cold.server_replay_db_ms": summarizeSamples([40, 41, 42]),
		},
		{
			bundle: {
				webRoot: "dist/web",
				jsBytes: 420_000,
				jsGzipBytes: 130_000,
				cssBytes: 32_000,
				cssGzipBytes: 7_200,
				files: [
					{ path: "assets/index.js", bytes: 420_000, gzipBytes: 130_000 },
				],
			},
			artifacts: [
				{
					kind: "trace",
					scenario: "web.cold",
					path: "artifacts/trace.json?key=pek_secretEntryKey12345",
				},
			],
		},
	);

	const cleanReport = sanitizeBaselineReport(leakyReport);
	assert.deepEqual(findLeakedSecrets(JSON.stringify(cleanReport)), []);

	const baselineMd = formatBaselineMarkdown(leakyReport);
	assert.match(baselineMd, /# Benchmark Baseline:/);
	assert.match(baselineMd, /## Bundle Size/);
	assert.match(baselineMd, /web\.cold\.room_open_to_rendered_ms/);
	assert.deepEqual(findLeakedSecrets(baselineMd), []);

	const afterReport = makeReport(
		"after",
		{
			"web.cold.room_open_to_rendered_ms": summarizeSamples([130, 132, 134]),
			"web.cold.server_replay_db_ms": summarizeSamples([68, 69, 70]),
		},
		{
			profile: fixturePresets.heavy,
			bundle: {
				webRoot: "dist/web",
				jsBytes: 450_000,
				jsGzipBytes: 140_000,
				cssBytes: 32_000,
				cssGzipBytes: 7_200,
				files: [
					{ path: "assets/index.js", bytes: 450_000, gzipBytes: 140_000 },
				],
			},
		},
	);

	const diff = compareBaselines(cleanReport, afterReport);
	assert.equal(diff.profileMismatch, true);
	const diffMd = formatDiffMarkdown(diff);
	assert.match(diffMd, /# Benchmark Diff:/);
	assert.match(diffMd, /Fixture profiles differ/);
	assert.match(diffMd, /## Top Regressions/);
	assert.match(diffMd, /## Stage Attribution/);
	assert.match(diffMd, /## Bundle Delta/);
	assert.deepEqual(findLeakedSecrets(diffMd), []);
});

test("compareBaselines suppresses sub-3% overlapping shifts and handles overlapping shifts exceeding spread", () => {
	const before = makeReport("before", {
		"web.stream.tiny_overlap_ms": summarizeSamples([100, 100.1, 101]),
		"web.stream.real_overlap_ms": summarizeSamples([90, 91, 100]),
		"web.stream.equal_ms": summarizeSamples([50, 50, 50]),
	});
	const after = makeReport("after", {
		"web.stream.tiny_overlap_ms": summarizeSamples([100.9, 101.8, 102]),
		"web.stream.real_overlap_ms": summarizeSamples([99, 108, 109]),
		"web.stream.equal_ms": summarizeSamples([50, 50, 50]),
	});

	const diff = compareBaselines(before, after);
	const byMetric = new Map(diff.metrics.map((entry) => [entry.metric, entry]));

	assert.equal(
		byMetric.get("web.stream.tiny_overlap_ms")?.verdict,
		"within-noise",
	);
	assert.equal(
		byMetric.get("web.stream.real_overlap_ms")?.verdict,
		"regressed",
	);
	assert.equal(byMetric.get("web.stream.equal_ms")?.verdict, "within-noise");

	const tinyDisjointBefore = makeReport("before", {
		"desktop.remote.cold.renderer_rss_mb": summarizeSamples([
			124.3, 124.5, 124.5,
		]),
	});
	const tinyDisjointAfter = makeReport("after", {
		"desktop.remote.cold.renderer_rss_mb": summarizeSamples([
			124.8, 125.1, 125.5,
		]),
	});
	const tinyDiff = compareBaselines(tinyDisjointBefore, tinyDisjointAfter);
	assert.equal(tinyDiff.metrics[0]?.verdict, "within-noise");
});

test("evaluateSlo enforces Option A targets and profile-scoped heavy frame rate SLOs", () => {
	const standardReport = makeReport("std", {
		"desktop.local.cold.total_to_interactive_ms": summarizeSamples([460, 470]),
		"desktop.remote.cold.total_to_interactive_ms": summarizeSamples([420, 430]),
		"desktop.local.stream.total_rss_mb": summarizeSamples([750, 760]),
		"web.stream.raf_p95_ms": summarizeSamples([35, 36]),
		"web.switch.heap_growth_mb": summarizeSamples([0.4, 0.45]),
	});
	const stdSlo = evaluateSlo(standardReport);
	assert.equal(stdSlo.passed, false);
	const byId = new Map(stdSlo.checks.map((entry) => [entry.id, entry]));
	assert.equal(byId.get("desktop-local-cold")?.status, "pass");
	assert.equal(byId.get("desktop-local-total-rss")?.status, "fail");
	assert.equal(byId.get("web-switch-heap-growth")?.status, "pass");
	assert.equal(byId.get("web-heavy-stream-raf-p95")?.status, "skipped");

	const heavyReport = makeReport(
		"heavy",
		{
			"web.stream.raf_p95_ms": summarizeSamples([35, 36]),
			"desktop.local.stream.raf_p95_ms": summarizeSamples([18, 19]),
		},
		{
			profile: fixturePresets.heavy,
			bundle: {
				webRoot: "dist/web",
				jsBytes: 600_000,
				jsGzipBytes: 195_000,
				cssBytes: 40_000,
				cssGzipBytes: 9_000,
				files: [],
			},
		},
	);
	const heavySlo = evaluateSlo(heavyReport);
	const heavyById = new Map(heavySlo.checks.map((entry) => [entry.id, entry]));
	assert.equal(heavyById.get("web-heavy-stream-raf-p95")?.status, "fail");
	assert.equal(
		heavyById.get("desktop-local-heavy-stream-raf-p95")?.status,
		"pass",
	);
	assert.equal(heavyById.get("web-bundle-js-gzip")?.status, "pass");
});
