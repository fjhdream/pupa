import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	createStartupPerf,
	type DesktopStartupSummary,
	parseSpawnEpoch,
} from "./startup-perf.ts";

test("records milestones relative to spawnEpochMs and computes all local phases", () => {
	let clock = 50;
	const perf = createStartupPerf({
		spawnEpochMs: 1_000,
		epochNow: () => 1_120,
		now: () => clock,
	});

	perf.setMode("this-computer");
	perf.setShellEnvMode("inherited");
	assert.equal(perf.mark("entry"), 120);

	clock = 52;
	assert.equal(perf.mark("single_instance_lock"), 122);

	clock = 55;
	assert.equal(perf.mark("shell_env_start"), 125);
	clock = 65;
	assert.equal(perf.mark("shell_env_done"), 135);

	clock = 70;
	perf.mark("config_loaded");
	clock = 72;
	perf.mark("choice_resolved");

	clock = 75;
	perf.mark("open_data_start");
	clock = 175;
	perf.mark("start_local_done");

	clock = 190;
	perf.mark("app_ready");
	clock = 230;
	perf.mark("window_created");
	clock = 232;
	perf.mark("load_url_start");
	clock = 382;
	perf.mark("ready_to_show");
	clock = 390;
	perf.mark("did_finish_load");
	clock = 442;
	perf.mark("renderer_interactive");

	const summary = perf.summary();
	assert.equal(summary.mode, "this-computer");
	assert.equal(summary.shellEnvMode, "inherited");
	assert.equal(summary.spawnEpochMs, 1_000);
	assert.equal(summary.entryEpochMs, 1_120);
	assert.deepEqual(summary.phasesMs, {
		preEntry: 120,
		shellEnv: 10,
		startLocal: 100,
		appReadyWait: 15,
		windowCreate: 40,
		loadToReadyToShow: 150,
		readyToShowToInteractive: 60,
		totalToReadyToShow: 452,
		totalToInteractive: 512,
	});
});

test("mark is idempotent on duplicate calls", () => {
	let clock = 10;
	const perf = createStartupPerf({
		now: () => clock,
		epochNow: () => 5_000,
	});

	clock = 25;
	const first = perf.mark("window_created");
	clock = 90;
	const second = perf.mark("window_created");

	assert.equal(first, 15);
	assert.equal(second, 15);
	assert.equal(perf.summary().milestonesMs.window_created, 15);
});

test("omits preEntry and startLocal when spawnEpochMs is absent in server mode", () => {
	let clock = 100;
	const perf = createStartupPerf({
		now: () => clock,
		epochNow: () => 2_000,
	});

	perf.setMode("server");
	perf.setShellEnvMode("probed");
	perf.mark("entry");

	clock = 110;
	perf.mark("shell_env_start");
	clock = 160;
	perf.mark("shell_env_done");

	clock = 170;
	perf.mark("open_data_start");
	clock = 210;
	perf.mark("app_ready");
	clock = 245;
	perf.mark("window_created");
	clock = 250;
	perf.mark("load_url_start");
	clock = 400;
	perf.mark("ready_to_show");

	const summary = perf.summary();
	assert.equal(summary.spawnEpochMs, null);
	assert.equal("preEntry" in summary.phasesMs, false);
	assert.equal("startLocal" in summary.phasesMs, false);
	assert.equal("readyToShowToInteractive" in summary.phasesMs, false);
	assert.equal("totalToInteractive" in summary.phasesMs, false);
	assert.deepEqual(summary.phasesMs, {
		shellEnv: 50,
		appReadyWait: 40,
		windowCreate: 35,
		loadToReadyToShow: 150,
		totalToReadyToShow: 300,
	});
});

test("clamps preEntry to zero if spawnEpochMs is ahead of entryEpochMs", () => {
	let clock = 10;
	const perf = createStartupPerf({
		spawnEpochMs: 2_050,
		epochNow: () => 2_000,
		now: () => clock,
	});

	clock = 25;
	assert.equal(perf.mark("ready_to_show"), 15);
	assert.equal(perf.summary().phasesMs.preEntry, 0);
	assert.equal(perf.summary().phasesMs.totalToReadyToShow, 15);
});

test("writeSummaryFile writes atomically, creates parent dirs, and overwrites cleanly", () => {
	const root = mkdtempSync(join(tmpdir(), "pupa-startup-perf-"));
	try {
		let clock = 0;
		const perf = createStartupPerf({
			spawnEpochMs: 10_000,
			epochNow: () => 10_080,
			now: () => clock,
		});
		perf.setMode("this-computer");
		perf.setShellEnvMode("failed");
		perf.mark("entry");
		clock = 200;
		perf.mark("did_finish_load");

		const outPath = join(root, "nested", "dir", "startup.json");
		perf.writeSummaryFile(outPath);
		assert.equal(existsSync(`${outPath}.tmp`), false);

		const initial = JSON.parse(
			readFileSync(outPath, "utf8"),
		) as DesktopStartupSummary;
		assert.equal(initial.mode, "this-computer");
		assert.equal(initial.shellEnvMode, "failed");
		assert.equal(initial.milestonesMs.did_finish_load, 280);
		assert.equal(initial.appMetricsAtReady, undefined);

		clock = 260;
		perf.mark("renderer_interactive");
		perf.setAppMetrics([
			{
				pid: 42,
				type: "Browser",
				workingSetKB: 120_000,
				peakWorkingSetKB: 140_000,
				cumulativeCpuSec: 0.45,
			},
		]);
		perf.setWebPerf({ firstPaintMs: 180 });
		perf.writeSummaryFile(outPath);
		assert.equal(existsSync(`${outPath}.tmp`), false);

		const final = JSON.parse(
			readFileSync(outPath, "utf8"),
		) as DesktopStartupSummary;
		assert.equal(final.milestonesMs.renderer_interactive, 340);
		assert.equal(final.phasesMs.totalToInteractive, 340);
		assert.deepEqual(final.appMetricsAtReady, [
			{
				pid: 42,
				type: "Browser",
				workingSetKB: 120_000,
				peakWorkingSetKB: 140_000,
				cumulativeCpuSec: 0.45,
			},
		]);
		assert.deepEqual(final.webPerf, { firstPaintMs: 180 });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("parseSpawnEpoch accepts positive finite epoch values and rejects invalid inputs", () => {
	assert.equal(parseSpawnEpoch("1733200000000"), 1733200000000);
	assert.equal(parseSpawnEpoch(" 1733200000000.5 "), 1733200000000.5);
	assert.equal(parseSpawnEpoch(undefined), null);
	assert.equal(parseSpawnEpoch(""), null);
	assert.equal(parseSpawnEpoch("   "), null);
	assert.equal(parseSpawnEpoch("0"), null);
	assert.equal(parseSpawnEpoch("-10"), null);
	assert.equal(parseSpawnEpoch("NaN"), null);
	assert.equal(parseSpawnEpoch("Infinity"), null);
	assert.equal(parseSpawnEpoch("abc"), null);
});

test("startup telemetry and server timing contain zero outbound network transport calls", () => {
	const desktopPerfSrc = readFileSync(
		new URL("./startup-perf.ts", import.meta.url),
		"utf8",
	);
	const serverTimingSrc = readFileSync(
		new URL("../server/timing.ts", import.meta.url),
		"utf8",
	);
	for (const source of [desktopPerfSrc, serverTimingSrc]) {
		assert.doesNotMatch(
			source,
			/\b(fetch|sendBeacon|XMLHttpRequest|node:http|node:https)\b/,
		);
	}
});
