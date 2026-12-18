import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { fixturePresets } from "./bench-fixtures.ts";
import {
	type BaselineDiff,
	BaselineReport,
	type MetricSummary,
	summarizeSamples,
} from "./bench-report.ts";
import { repoRoot } from "./session.ts";

const execFileAsync = promisify(execFile);

const runCtl = async (args: string[]) => {
	try {
		const result = await execFileAsync(
			process.execPath,
			["scripts/pupa-ctl.ts", ...args],
			{ cwd: repoRoot, encoding: "utf8" },
		);
		return { code: 0, stdout: result.stdout, stderr: result.stderr };
	} catch (error) {
		const failed = error as {
			code?: number;
			stdout?: string;
			stderr?: string;
		};
		return {
			code: failed.code ?? 1,
			stdout: failed.stdout ?? "",
			stderr: failed.stderr ?? "",
		};
	}
};

const makeBaseline = (
	label: string,
	metrics: Record<string, MetricSummary>,
	overrides?: Partial<BaselineReport>,
): BaselineReport =>
	BaselineReport.parse({
		schemaVersion: 1,
		label,
		createdAt: "2026-12-03T00:00:00.000Z",
		git: { sha: "abc123456789", branch: "main", dirty: false },
		host: {
			platform: "darwin",
			arch: "arm64",
			cpus: 10,
			loadAvg: [1.1, 1.2, 1.3],
			nodeVersion: process.version,
			electronVersion: "45.4.1",
		},
		profile: fixturePresets.standard,
		rounds: 5,
		metrics,
		units: {
			"web.cold.room_open_to_rendered_ms": "ms",
			"web.cold.server_events_replay_db_ms": "ms",
			"web.stream.raf_p95_ms": "ms",
			"web.stream.noisy_ms": "ms",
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

test("pupa-ctl help bench and help bench-diff print usage without starting a session", async () => {
	const benchHelp = await runCtl(["help", "bench"]);
	assert.equal(benchHelp.code, 0, benchHelp.stderr);
	assert.match(
		benchHelp.stdout,
		/^pupa-ctl bench \[web\|desktop\|all\|bundle\]/,
	);
	assert.match(benchHelp.stdout, /--profile/);
	assert.match(benchHelp.stdout, /--rounds/);
	assert.match(benchHelp.stdout, /--out/);
	assert.match(benchHelp.stdout, /--json/);
	assert.equal(benchHelp.stderr.includes("starting session"), false);

	const benchFlagHelp = await runCtl(["bench", "--help"]);
	assert.equal(benchFlagHelp.code, 0, benchFlagHelp.stderr);
	assert.equal(benchFlagHelp.stdout, benchHelp.stdout);

	const diffHelp = await runCtl(["help", "bench-diff"]);
	assert.equal(diffHelp.code, 0, diffHelp.stderr);
	assert.match(
		diffHelp.stdout,
		/^pupa-ctl bench-diff <before\.json> <after\.json>/,
	);
	assert.match(diffHelp.stdout, /--out/);
	assert.match(diffHelp.stdout, /--json/);
	assert.equal(diffHelp.stderr.includes("starting session"), false);

	const diffFlagHelp = await runCtl(["bench-diff", "--help"]);
	assert.equal(diffFlagHelp.code, 0, diffFlagHelp.stderr);
	assert.equal(diffFlagHelp.stdout, diffHelp.stdout);
});

test("pupa-ctl bench rejects unknown targets and invalid flags without starting a session", async () => {
	const cases: ReadonlyArray<{ args: string[]; pattern: RegExp }> = [
		{ args: ["bench", "mobile"], pattern: /Unknown bench target "mobile"/ },
		{ args: ["bench", "web", "extra"], pattern: /takes 0 to 1 argument/ },
		{ args: ["bench", "web", "--rounds", "0"], pattern: /Invalid --rounds/ },
		{ args: ["bench", "web", "--rounds", "2.5"], pattern: /Invalid --rounds/ },
		{ args: ["bench", "web", "--rounds=-1"], pattern: /Invalid --rounds/ },
		{
			args: ["bench", "web", "--profile", "ultra"],
			pattern: /Unknown fixture profile "ultra"/,
		},
		{
			args: ["bench", "desktop", "--mode", "remote"],
			pattern: /[Uu]nknown.*--mode/,
		},
		{
			args: ["bench", "web", "--scenarios", "cold,bogus"],
			pattern: /Invalid scenario "bogus"/,
		},
		{
			args: ["bench", "desktop", "--scenarios", "switch"],
			pattern: /(?:Desktop benchmark only supports scenarios|requires macOS)/,
		},
		{ args: ["bench", "web", "--rooms", "0"], pattern: /Invalid --rooms/ },
		{
			args: ["bench", "web", "--messages", "many"],
			pattern: /Invalid --messages/,
		},
		{
			args: ["bench", "web", "--completed-runs=-1"],
			pattern: /Invalid --completed-runs/,
		},
		{
			args: ["bench", "web", "--label", "../escape"],
			pattern: /Invalid --label/,
		},
		{
			args: ["bench", "web", "--dry-run"],
			pattern: /does not take --dry-run/,
		},
	];

	for (const item of cases) {
		const res = await runCtl(item.args);
		assert.equal(res.code, 1, `expected exit 1 for ${item.args.join(" ")}`);
		assert.match(res.stderr, item.pattern, item.args.join(" "));
		assert.equal(
			res.stderr.includes("starting session"),
			false,
			`must not spawn daemon for ${item.args.join(" ")}`,
		);
	}
});

test("pupa-ctl bench-diff compares two baselines, suppresses noise, and writes Markdown", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-bench-diff-test-"));
	try {
		const beforePath = join(dir, "before.json");
		const afterPath = join(dir, "after.json");
		const outPath = join(dir, "diff-report.md");
		const jsonOutPath = join(dir, "diff-report-json-mode.md");

		const before = makeBaseline("before-baseline", {
			"web.cold.room_open_to_rendered_ms": summarizeSamples([
				100, 102, 104, 105, 106,
			]),
			"web.cold.server_events_replay_db_ms": summarizeSamples([
				40, 41, 42, 43, 44,
			]),
			"web.stream.raf_p95_ms": summarizeSamples([28, 30, 31, 32, 33]),
			"web.stream.noisy_ms": summarizeSamples([50, 58, 62, 68, 72]),
			"web.only_before_ms": summarizeSamples([10, 11, 12]),
		});
		const after = makeBaseline("after-baseline", {
			"web.cold.room_open_to_rendered_ms": summarizeSamples([
				140, 144, 145, 148, 150,
			]),
			"web.cold.server_events_replay_db_ms": summarizeSamples([
				74, 75, 76, 77, 78,
			]),
			"web.stream.raf_p95_ms": summarizeSamples([15, 16, 17, 18, 19]),
			"web.stream.noisy_ms": summarizeSamples([54, 62, 67, 71, 76]),
			"web.only_after_ms": summarizeSamples([20, 21, 22]),
		});

		writeFileSync(beforePath, `${JSON.stringify(before, null, 2)}\n`, "utf8");
		writeFileSync(afterPath, `${JSON.stringify(after, null, 2)}\n`, "utf8");

		const res = await runCtl([
			"bench-diff",
			beforePath,
			afterPath,
			"--out",
			outPath,
		]);
		assert.equal(res.code, 0, res.stderr);
		assert.equal(res.stderr, "");
		assert.equal(existsSync(outPath), true);

		const savedMarkdown = readFileSync(outPath, "utf8");
		assert.equal(savedMarkdown, res.stdout);
		assert.match(
			savedMarkdown,
			/# Benchmark Diff: before-baseline -> after-baseline/,
		);
		assert.match(
			savedMarkdown,
			/\*\*Summary\*\*: 2 regressed \(2 redline\), 1 improved, 1 within noise \(shared metrics: 4\)\./,
		);
		assert.match(savedMarkdown, /## Redline Regressions/);
		assert.match(savedMarkdown, /## Top Regressions/);
		assert.match(savedMarkdown, /## Top Improvements/);
		assert.match(savedMarkdown, /## Stage Attribution/);
		assert.match(savedMarkdown, /## Removed Metrics \(only in before\)/);
		assert.match(savedMarkdown, /## Added Metrics \(only in after\)/);

		const topRegSection = savedMarkdown
			.split("## Top Regressions")[1]
			?.split("## Top Improvements")[0];
		assert.ok(topRegSection !== undefined);
		assert.match(topRegSection, /web\.cold\.room_open_to_rendered_ms/);
		assert.match(topRegSection, /web\.cold\.server_events_replay_db_ms/);
		assert.equal(topRegSection.includes("web.stream.noisy_ms"), false);

		const topImpSection = savedMarkdown
			.split("## Top Improvements")[1]
			?.split("## Stage Attribution")[0];
		assert.ok(topImpSection !== undefined);
		assert.match(topImpSection, /web\.stream\.raf_p95_ms/);
		assert.equal(topImpSection.includes("web.stream.noisy_ms"), false);

		assert.match(
			savedMarkdown,
			/\| `web\.stream\.noisy_ms` \|.*\| yes \| within-noise \|/,
		);

		const jsonRes = await runCtl([
			"bench-diff",
			beforePath,
			afterPath,
			"--json",
			"--out",
			jsonOutPath,
		]);
		assert.equal(jsonRes.code, 0, jsonRes.stderr);
		const parsed = JSON.parse(jsonRes.stdout) as BaselineDiff;
		assert.deepEqual(parsed.counts, {
			regressed: 2,
			redline: 2,
			improved: 1,
			withinNoise: 1,
		});
		assert.equal(parsed.redlines.length, 2);

		const enforced = await runCtl([
			"bench-diff",
			beforePath,
			afterPath,
			"--enforce-redline",
		]);
		assert.equal(enforced.code, 1);
		assert.match(enforced.stderr, /Redline regressions/);

		const cleanEnforced = await runCtl([
			"bench-diff",
			beforePath,
			beforePath,
			"--enforce-redline",
		]);
		assert.equal(cleanEnforced.code, 0, cleanEnforced.stderr);
		assert.deepEqual(parsed.onlyInBefore, ["web.only_before_ms"]);
		assert.deepEqual(parsed.onlyInAfter, ["web.only_after_ms"]);
		assert.equal(readFileSync(jsonOutPath, "utf8"), savedMarkdown);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("pupa-ctl bench-diff rejects wrong argument count and invalid input files", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-bench-diff-err-"));
	try {
		const brokenJson = join(dir, "broken.json");
		const wrongSchema = join(dir, "wrong-schema.json");
		const validPath = join(dir, "valid.json");
		writeFileSync(brokenJson, "{not valid json", "utf8");
		writeFileSync(wrongSchema, JSON.stringify({ schemaVersion: 99 }), "utf8");
		writeFileSync(validPath, JSON.stringify(makeBaseline("ok", {})), "utf8");

		const oneArg = await runCtl(["bench-diff", validPath]);
		assert.equal(oneArg.code, 1);
		assert.match(oneArg.stderr, /takes 2 argument/);
		assert.match(oneArg.stderr, /pupa-ctl help bench-diff/);

		const missing = await runCtl([
			"bench-diff",
			join(dir, "missing.json"),
			validPath,
		]);
		assert.equal(missing.code, 1);
		assert.match(missing.stderr, /Could not read baseline file/);

		const invalidJson = await runCtl(["bench-diff", brokenJson, validPath]);
		assert.equal(invalidJson.code, 1);
		assert.match(invalidJson.stderr, /not valid JSON/);

		const badSchema = await runCtl(["bench-diff", wrongSchema, validPath]);
		assert.equal(badSchema.code, 1);
		assert.match(badSchema.stderr, /does not match BaselineReport v1/);

		const dryRun = await runCtl([
			"bench-diff",
			validPath,
			validPath,
			"--dry-run",
		]);
		assert.equal(dryRun.code, 1);
		assert.match(dryRun.stderr, /does not take --dry-run/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
