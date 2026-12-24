import { z } from "zod";
import { FixtureProfile } from "./bench-fixtures.ts";
import {
	findLeakedSecrets,
	sanitizeJsonValue,
	sanitizeText,
} from "./sanitize.ts";

export const MetricSummary = z.object({
	n: z.number().int().nonnegative(),
	min: z.number(),
	p50: z.number(),
	p95: z.number(),
	max: z.number(),
	spread: z.number(),
	relSpreadPct: z.number(),
});
export type MetricSummary = z.infer<typeof MetricSummary>;

export const BundleFileSummary = z.object({
	path: z.string(),
	bytes: z.number(),
	gzipBytes: z.number(),
});
export type BundleFileSummary = z.infer<typeof BundleFileSummary>;

export const BundleSummary = z.object({
	webRoot: z.string(),
	jsBytes: z.number(),
	jsGzipBytes: z.number(),
	cssBytes: z.number(),
	cssGzipBytes: z.number(),
	files: z.array(BundleFileSummary),
});
export type BundleSummary = z.infer<typeof BundleSummary>;

export const BaselineArtifact = z.object({
	kind: z.string(),
	scenario: z.string(),
	path: z.string(),
});
export type BaselineArtifact = z.infer<typeof BaselineArtifact>;

export const BaselineChecks = z.object({
	prodBuildVerified: z.boolean().nullable(),
	errors: z.array(z.string()),
	residualProcesses: z.array(z.string()),
	secretLeaks: z.array(z.string()),
});
export type BaselineChecks = z.infer<typeof BaselineChecks>;

export const BaselineGit = z.object({
	sha: z.string(),
	branch: z.string(),
	dirty: z.boolean(),
});
export type BaselineGit = z.infer<typeof BaselineGit>;

export const BaselineHost = z.object({
	platform: z.string(),
	arch: z.string(),
	cpus: z.number(),
	loadAvg: z.tuple([z.number(), z.number(), z.number()]),
	nodeVersion: z.string(),
	electronVersion: z.string().nullable(),
});
export type BaselineHost = z.infer<typeof BaselineHost>;

export const SloCheckResult = z.object({
	id: z.string(),
	metric: z.string(),
	limit: z.number(),
	unit: z.string(),
	actual: z.number().nullable(),
	status: z.enum(["pass", "fail", "skipped"]),
	reason: z.string().optional(),
});
export type SloCheckResult = z.infer<typeof SloCheckResult>;

export const SloEvaluation = z.object({
	passed: z.boolean(),
	failedCount: z.number().int().nonnegative(),
	checks: z.array(SloCheckResult),
});
export type SloEvaluation = z.infer<typeof SloEvaluation>;

export const BaselineReport = z.object({
	schemaVersion: z.literal(1),
	label: z.string(),
	createdAt: z.string(),
	git: BaselineGit,
	host: BaselineHost,
	profile: FixtureProfile,
	rounds: z.number().int().positive(),
	bundle: BundleSummary.optional(),
	metrics: z.record(z.string(), MetricSummary),
	units: z.record(z.string(), z.string()).default({}),
	rawRounds: z.array(z.record(z.string(), z.unknown())),
	artifacts: z.array(BaselineArtifact),
	checks: BaselineChecks,
	slo: SloEvaluation.optional(),
});
export type BaselineReport = z.infer<typeof BaselineReport>;

export type SloTarget = {
	id: string;
	metric: string;
	limit: number;
	unit: string;
	profileScope: "all" | "heavy";
	kind: "metric" | "bundle-js-gzip";
};

// The browser downloads every JS file in dist/web on first load, so the SLO
// sums them. Raised from 200 KiB on 2026-12-17, when main measured 206,252 B
// and the bundle held no waste: react-dom is 202 KiB raw, the markdown stack
// 105 KiB, zod 26 KiB, and web/vite.config.ts already strips what those ship
// unused. Raised from 208 KiB on 2026-12-24, when main measured 212,910 B: 466 B
// more hide the secrets of printed objects and assignments in diagnostics.
// Raise it again only with the measurement that forces it, and say what the
// bytes bought.
export const JS_GZIP_LIMIT_BYTES = 209 * 1024;
export const REDLINE_REGRESSION_PCT = 5;

export const SLO_TARGETS: readonly SloTarget[] = [
	{
		id: "desktop-remote-cold",
		metric: "desktop.remote.cold.total_to_interactive_ms",
		limit: 500,
		unit: "ms",
		profileScope: "all",
		kind: "metric",
	},
	{
		id: "web-heavy-stream-raf-p95",
		metric: "web.stream.raf_p95_ms",
		limit: 20,
		unit: "ms",
		profileScope: "heavy",
		kind: "metric",
	},
	{
		id: "desktop-remote-heavy-stream-raf-p95",
		metric: "desktop.remote.stream.raf_p95_ms",
		limit: 20,
		unit: "ms",
		profileScope: "heavy",
		kind: "metric",
	},
	{
		id: "desktop-remote-total-rss",
		metric: "desktop.remote.stream.total_rss_mb",
		limit: 700,
		unit: "MB",
		profileScope: "all",
		kind: "metric",
	},
	{
		id: "web-switch-heap-growth",
		metric: "web.switch.heap_growth_mb",
		limit: 0.5,
		unit: "MB",
		profileScope: "all",
		kind: "metric",
	},
	{
		id: "web-bundle-js-gzip",
		metric: "bundle.js_gzip_bytes",
		limit: JS_GZIP_LIMIT_BYTES,
		unit: "B",
		profileScope: "all",
		kind: "bundle-js-gzip",
	},
];

export const evaluateSlo = (report: BaselineReport): SloEvaluation => {
	const checks: SloCheckResult[] = SLO_TARGETS.map((target) => {
		if (target.profileScope === "heavy" && report.profile.name !== "heavy") {
			return {
				id: target.id,
				metric: target.metric,
				limit: target.limit,
				unit: target.unit,
				actual: null,
				status: "skipped",
				reason: "applies to heavy profile",
			};
		}
		const actual =
			target.kind === "bundle-js-gzip"
				? (report.bundle?.jsGzipBytes ?? null)
				: (report.metrics[target.metric]?.p50 ?? null);
		if (actual === null) {
			return {
				id: target.id,
				metric: target.metric,
				limit: target.limit,
				unit: target.unit,
				actual: null,
				status: "skipped",
				reason: "not measured",
			};
		}
		return {
			id: target.id,
			metric: target.metric,
			limit: target.limit,
			unit: target.unit,
			actual,
			status: actual <= target.limit ? "pass" : "fail",
		};
	});
	const failedCount = checks.filter((entry) => entry.status === "fail").length;
	return {
		passed: failedCount === 0,
		failedCount,
		checks,
	};
};

const quantile = (sorted: readonly number[], q: number): number => {
	const count = sorted.length;
	if (count === 0) return 0;
	if (count === 1) return sorted[0] ?? 0;
	const pos = (count - 1) * q;
	const lo = Math.floor(pos);
	const hi = Math.ceil(pos);
	const loVal = sorted[lo] ?? 0;
	const hiVal = sorted[hi] ?? loVal;
	if (lo === hi) return loVal;
	return loVal + (hiVal - loVal) * (pos - lo);
};

export const summarizeSamples = (values: readonly number[]): MetricSummary => {
	const finite = values.filter((value) => Number.isFinite(value));
	if (finite.length === 0) {
		return {
			n: 0,
			min: 0,
			p50: 0,
			p95: 0,
			max: 0,
			spread: 0,
			relSpreadPct: 0,
		};
	}
	const sorted = [...finite].sort((a, b) => a - b);
	const min = sorted[0] ?? 0;
	const max = sorted[sorted.length - 1] ?? 0;
	const p50 = quantile(sorted, 0.5);
	const p95 = quantile(sorted, 0.95);
	const spread = max - min;
	const relSpreadPct = p50 > 0 ? (spread / p50) * 100 : 0;
	return {
		n: sorted.length,
		min,
		p50,
		p95,
		max,
		spread,
		relSpreadPct,
	};
};

export const sanitizeBaselineReport = (
	report: BaselineReport,
): BaselineReport => {
	const sanitized = sanitizeJsonValue(report);
	const leaks = findLeakedSecrets(JSON.stringify(sanitized));
	if (leaks.length === 0) return sanitized;
	return {
		...sanitized,
		checks: {
			...sanitized.checks,
			secretLeaks: [...new Set([...sanitized.checks.secretLeaks, ...leaks])],
		},
	};
};

export type DiffVerdict = "regressed" | "improved" | "within-noise";

export type MetricDiff = {
	metric: string;
	unit: string;
	beforeP50: number;
	afterP50: number;
	deltaP50: number;
	deltaPct: number;
	beforeP95: number;
	afterP95: number;
	deltaP95: number;
	beforeRange: [number, number];
	afterRange: [number, number];
	rangesOverlap: boolean;
	verdict: DiffVerdict;
	redline: boolean;
};

export type StageAttributionContributor = {
	metric: string;
	deltaP50: number;
	deltaPct: number;
	shareOfTotalDeltaPct: number | null;
	verdict: DiffVerdict;
};

export type StageAttribution = {
	group: string;
	totalMetric: string | null;
	totalDeltaP50: number | null;
	unit: string;
	contributors: StageAttributionContributor[];
};

export type BundleDelta = {
	jsBytesDelta: number;
	jsGzipBytesDelta: number;
	cssBytesDelta: number;
	cssGzipBytesDelta: number;
};

export type BaselineDiffEndpoint = {
	label: string;
	createdAt: string;
	git: BaselineGit;
	rounds: number;
	profile: FixtureProfile;
};

export type BaselineDiff = {
	before: BaselineDiffEndpoint;
	after: BaselineDiffEndpoint;
	profileMismatch: boolean;
	metrics: MetricDiff[];
	onlyInBefore: string[];
	onlyInAfter: string[];
	counts: {
		regressed: number;
		redline: number;
		improved: number;
		withinNoise: number;
	};
	redlines: MetricDiff[];
	topRegressions: MetricDiff[];
	topImprovements: MetricDiff[];
	stageAttribution: StageAttribution[];
	bundleDelta: BundleDelta | null;
};

const higherIsBetterUnits = new Set(["fps", "ops/s", "steps/s", "req/s"]);

const isHigherBetter = (metric: string, unit: string): boolean =>
	higherIsBetterUnits.has(unit.toLowerCase()) ||
	/(?:^|[._])(?:fps|throughput|ops_per_sec|steps_per_sec)$/.test(metric);

const inferUnit = (metric: string, explicit?: string): string => {
	if (explicit !== undefined && explicit !== "") return explicit;
	if (metric.endsWith("_ms")) return "ms";
	if (metric.endsWith("_pct")) return "%";
	if (metric.endsWith("_mb")) return "MB";
	if (metric.endsWith("_kb")) return "KB";
	if (metric.endsWith("_bytes")) return "B";
	if (metric.endsWith("_fps")) return "fps";
	if (metric.endsWith("_count")) return "count";
	return "";
};

const classifyDiff = (
	metric: string,
	unit: string,
	before: MetricSummary,
	after: MetricSummary,
	deltaP50: number,
	deltaPct: number,
	rangesOverlap: boolean,
): DiffVerdict => {
	if (
		rangesOverlap &&
		Math.abs(deltaP50) <= Math.max(before.spread, after.spread)
	) {
		return "within-noise";
	}
	if (deltaP50 === 0) return "within-noise";
	if (Math.abs(deltaPct) < 1) return "within-noise";
	if (rangesOverlap && Math.abs(deltaPct) < 3) return "within-noise";
	if (isHigherBetter(metric, unit)) {
		return deltaP50 < 0 ? "regressed" : "improved";
	}
	return deltaP50 > 0 ? "regressed" : "improved";
};

const scenarioGroupOf = (metric: string): string => {
	const lastDot = metric.lastIndexOf(".");
	return lastDot === -1 ? "general" : metric.slice(0, lastDot);
};

const isPrimaryTotalLeaf = (leaf: string): boolean =>
	leaf === "total_ms" ||
	leaf === "total_to_interactive_ms" ||
	leaf === "room_open_to_rendered_ms" ||
	leaf === "stream_total_ms" ||
	(leaf.endsWith("_total_ms") && !leaf.startsWith("phase_"));

const buildStageAttribution = (
	diffs: readonly MetricDiff[],
): StageAttribution[] => {
	const byGroup = new Map<string, MetricDiff[]>();
	for (const entry of diffs) {
		const group = scenarioGroupOf(entry.metric);
		const list = byGroup.get(group) ?? [];
		list.push(entry);
		byGroup.set(group, list);
	}

	const attributions: StageAttribution[] = [];
	for (const [group, entries] of byGroup) {
		if (entries.length < 2) continue;
		const totalEntry = entries.find((entry) => {
			const leaf = entry.metric.slice(entry.metric.lastIndexOf(".") + 1);
			return isPrimaryTotalLeaf(leaf);
		});
		const unit = totalEntry?.unit ?? entries[0]?.unit ?? "";
		const sameUnit = entries.filter(
			(entry) => entry.unit === unit && entry !== totalEntry,
		);
		const moved = sameUnit
			.filter((entry) => entry.deltaP50 !== 0)
			.sort((a, b) => Math.abs(b.deltaP50) - Math.abs(a.deltaP50));
		const hasSignal =
			totalEntry?.verdict !== "within-noise" ||
			moved.some((entry) => entry.verdict !== "within-noise");
		if (!hasSignal || moved.length === 0) continue;

		const totalDeltaP50 = totalEntry?.deltaP50 ?? null;
		const contributors: StageAttributionContributor[] = moved
			.slice(0, 5)
			.map((entry) => ({
				metric: entry.metric,
				deltaP50: entry.deltaP50,
				deltaPct: entry.deltaPct,
				shareOfTotalDeltaPct:
					totalDeltaP50 !== null && totalDeltaP50 !== 0
						? (entry.deltaP50 / totalDeltaP50) * 100
						: null,
				verdict: entry.verdict,
			}));

		attributions.push({
			group,
			totalMetric: totalEntry?.metric ?? null,
			totalDeltaP50,
			unit,
			contributors,
		});
	}

	return attributions.sort(
		(a, b) =>
			Math.abs(b.totalDeltaP50 ?? b.contributors[0]?.deltaP50 ?? 0) -
			Math.abs(a.totalDeltaP50 ?? a.contributors[0]?.deltaP50 ?? 0),
	);
};

const profilesMatch = (a: FixtureProfile, b: FixtureProfile): boolean =>
	a.name === b.name &&
	a.rooms === b.rooms &&
	a.messagesPerRoom === b.messagesPerRoom &&
	a.completedRunsPerRoom === b.completedRunsPerRoom &&
	a.stepsPerCompletedRun === b.stepsPerCompletedRun &&
	a.streamingSteps === b.streamingSteps &&
	a.streamingIntervalMs === b.streamingIntervalMs &&
	a.concurrentAgents === b.concurrentAgents;

const rankByImpact = (a: MetricDiff, b: MetricDiff): number => {
	const pctDiff = Math.abs(b.deltaPct) - Math.abs(a.deltaPct);
	if (Math.abs(pctDiff) > 1e-9) return pctDiff;
	return Math.abs(b.deltaP50) - Math.abs(a.deltaP50);
};

export const compareBaselines = (
	before: BaselineReport,
	after: BaselineReport,
): BaselineDiff => {
	const beforeKeys = Object.keys(before.metrics).sort();
	const afterKeys = Object.keys(after.metrics).sort();
	const beforeSet = new Set(beforeKeys);
	const afterSet = new Set(afterKeys);

	const sharedKeys = beforeKeys.filter((key) => afterSet.has(key));
	const onlyInBefore = beforeKeys.filter((key) => !afterSet.has(key));
	const onlyInAfter = afterKeys.filter((key) => !beforeSet.has(key));

	const diffs: MetricDiff[] = [];
	for (const metric of sharedKeys) {
		const b = before.metrics[metric];
		const a = after.metrics[metric];
		if (b === undefined || a === undefined) continue;
		const unit = inferUnit(metric, after.units[metric] ?? before.units[metric]);
		const deltaP50 = a.p50 - b.p50;
		const deltaPct =
			b.p50 !== 0
				? (deltaP50 / Math.abs(b.p50)) * 100
				: deltaP50 === 0
					? 0
					: deltaP50 > 0
						? 100
						: -100;
		const deltaP95 = a.p95 - b.p95;
		const rangesOverlap = b.min <= a.max && a.min <= b.max;
		const verdict = classifyDiff(
			metric,
			unit,
			b,
			a,
			deltaP50,
			deltaPct,
			rangesOverlap,
		);
		const redline =
			verdict === "regressed" &&
			!rangesOverlap &&
			Math.abs(deltaPct) > REDLINE_REGRESSION_PCT;
		diffs.push({
			metric,
			unit,
			beforeP50: b.p50,
			afterP50: a.p50,
			deltaP50,
			deltaPct,
			beforeP95: b.p95,
			afterP95: a.p95,
			deltaP95,
			beforeRange: [b.min, b.max],
			afterRange: [a.min, a.max],
			rangesOverlap,
			verdict,
			redline,
		});
	}

	const regressed = diffs.filter((entry) => entry.verdict === "regressed");
	const redlines = diffs.filter((entry) => entry.redline);
	const improved = diffs.filter((entry) => entry.verdict === "improved");
	const withinNoise = diffs.filter((entry) => entry.verdict === "within-noise");

	const bundleDelta: BundleDelta | null =
		before.bundle !== undefined && after.bundle !== undefined
			? {
					jsBytesDelta: after.bundle.jsBytes - before.bundle.jsBytes,
					jsGzipBytesDelta:
						after.bundle.jsGzipBytes - before.bundle.jsGzipBytes,
					cssBytesDelta: after.bundle.cssBytes - before.bundle.cssBytes,
					cssGzipBytesDelta:
						after.bundle.cssGzipBytes - before.bundle.cssGzipBytes,
				}
			: null;

	return {
		before: {
			label: before.label,
			createdAt: before.createdAt,
			git: before.git,
			rounds: before.rounds,
			profile: before.profile,
		},
		after: {
			label: after.label,
			createdAt: after.createdAt,
			git: after.git,
			rounds: after.rounds,
			profile: after.profile,
		},
		profileMismatch: !profilesMatch(before.profile, after.profile),
		metrics: diffs,
		onlyInBefore,
		onlyInAfter,
		counts: {
			regressed: regressed.length,
			redline: redlines.length,
			improved: improved.length,
			withinNoise: withinNoise.length,
		},
		redlines: [...redlines].sort(rankByImpact),
		topRegressions: [...regressed].sort(rankByImpact).slice(0, 10),
		topImprovements: [...improved].sort(rankByImpact).slice(0, 10),
		stageAttribution: buildStageAttribution(diffs),
		bundleDelta,
	};
};

const formatNum = (value: number): string => {
	if (!Number.isFinite(value)) return "0";
	if (Number.isInteger(value)) return String(value);
	return Math.abs(value) >= 100 ? value.toFixed(1) : value.toFixed(2);
};

const formatSigned = (value: number): string =>
	`${value > 0 ? "+" : ""}${formatNum(value)}`;

const formatSignedPct = (value: number): string =>
	`${value > 0 ? "+" : ""}${value.toFixed(1)}%`;

const formatBytes = (bytes: number): string => {
	const abs = Math.abs(bytes);
	const sign = bytes < 0 ? "-" : "";
	if (abs >= 1024 * 1024)
		return `${sign}${(abs / (1024 * 1024)).toFixed(2)} MiB`;
	if (abs >= 1024) return `${sign}${(abs / 1024).toFixed(1)} KiB`;
	return `${bytes} B`;
};

const formatSignedBytes = (bytes: number): string =>
	`${bytes > 0 ? "+" : ""}${formatBytes(bytes)}`;

const formatRange = (range: readonly [number, number]): string =>
	`[${formatNum(range[0])}..${formatNum(range[1])}]`;

export const formatBaselineMarkdown = (report: BaselineReport): string => {
	const lines: string[] = [
		`# Benchmark Baseline: ${report.label}`,
		"",
		`- **Created**: ${report.createdAt}`,
		`- **Git**: \`${report.git.sha}\` on \`${report.git.branch}\`${report.git.dirty ? " (dirty)" : ""}`,
		`- **Host**: ${report.host.platform}/${report.host.arch}, ${report.host.cpus} CPUs, loadAvg ${report.host.loadAvg.map((v) => v.toFixed(2)).join(" / ")}, Node ${report.host.nodeVersion}${report.host.electronVersion === null ? "" : `, Electron ${report.host.electronVersion}`}`,
		`- **Profile**: \`${report.profile.name}\` (rooms=${report.profile.rooms}, messages/room=${report.profile.messagesPerRoom}, runs/room=${report.profile.completedRunsPerRoom}x${report.profile.stepsPerCompletedRun}, stream=${report.profile.streamingSteps}@${report.profile.streamingIntervalMs}ms, agents=${report.profile.concurrentAgents}), **Rounds**: ${report.rounds}`,
		"",
		"## Checks",
		"",
		`- Production build verified: ${report.checks.prodBuildVerified === null ? "n/a" : report.checks.prodBuildVerified ? "yes" : "no"}`,
		`- Errors: ${report.checks.errors.length}`,
		`- Residual processes: ${report.checks.residualProcesses.length}`,
		`- Secret leaks: ${report.checks.secretLeaks.length}`,
	];

	if (report.checks.errors.length > 0) {
		lines.push("", "### Recorded Errors", "");
		for (const err of report.checks.errors) lines.push(`- ${err}`);
	}

	if (report.bundle !== undefined) {
		lines.push(
			"",
			"## Bundle Size",
			"",
			`- Web root: \`${report.bundle.webRoot}\``,
			`- JS: ${formatBytes(report.bundle.jsBytes)} raw (${formatBytes(report.bundle.jsGzipBytes)} gzip)`,
			`- CSS: ${formatBytes(report.bundle.cssBytes)} raw (${formatBytes(report.bundle.cssGzipBytes)} gzip)`,
		);
		if (report.bundle.files.length > 0) {
			lines.push(
				"",
				"| Asset | Raw | Gzip |",
				"| --- | ---: | ---: |",
				...report.bundle.files
					.slice(0, 15)
					.map(
						(file) =>
							`| \`${file.path}\` | ${formatBytes(file.bytes)} | ${formatBytes(file.gzipBytes)} |`,
					),
			);
		}
	}

	const slo = report.slo ?? evaluateSlo(report);
	const activeSlo = slo.checks.filter((entry) => entry.status !== "skipped");
	lines.push(
		"",
		"## SLO Targets",
		"",
		`- Evaluated: ${activeSlo.length} active (${slo.failedCount} failed)`,
	);
	if (slo.checks.length > 0) {
		lines.push(
			"",
			"| Metric | Actual | Limit | Status |",
			"| --- | ---: | ---: | --- |",
			...slo.checks.map((entry) => {
				const fmtVal = (value: number) =>
					entry.unit === "B"
						? formatBytes(value)
						: `${formatNum(value)} ${entry.unit}`;
				const actualText = entry.actual === null ? "–" : fmtVal(entry.actual);
				const limitText = `<= ${fmtVal(entry.limit)}`;
				const statusText =
					entry.status === "skipped"
						? `skipped (${entry.reason ?? "n/a"})`
						: entry.status.toUpperCase();
				return `| \`${entry.metric}\` | ${actualText} | ${limitText} | ${statusText} |`;
			}),
		);
	}

	const metricNames = Object.keys(report.metrics).sort();
	lines.push("", "## Metrics", "");
	if (metricNames.length === 0) {
		lines.push("_No metrics recorded._");
	} else {
		lines.push(
			"| Metric | Unit | n | p50 | p95 | min..max | Spread | Rel Spread |",
			"| --- | --- | ---: | ---: | ---: | --- | ---: | ---: |",
		);
		for (const name of metricNames) {
			const summary = report.metrics[name];
			if (summary === undefined) continue;
			const unit = inferUnit(name, report.units[name]);
			lines.push(
				`| \`${name}\` | ${unit} | ${summary.n} | ${formatNum(summary.p50)} | ${formatNum(summary.p95)} | ${formatRange([summary.min, summary.max])} | ${formatNum(summary.spread)} | ${summary.relSpreadPct.toFixed(1)}% |`,
			);
		}
	}

	if (report.artifacts.length > 0) {
		lines.push(
			"",
			"## Artifacts",
			"",
			"| Scenario | Kind | Path |",
			"| --- | --- | --- |",
			...report.artifacts.map(
				(artifact) =>
					`| ${artifact.scenario} | ${artifact.kind} | \`${artifact.path}\` |`,
			),
		);
	}

	return sanitizeText(`${lines.join("\n")}\n`);
};

export const formatDiffMarkdown = (diff: BaselineDiff): string => {
	const lines: string[] = [
		`# Benchmark Diff: ${diff.before.label} -> ${diff.after.label}`,
		"",
		"| Field | Before | After |",
		"| --- | --- | --- |",
		`| Label | ${diff.before.label} | ${diff.after.label} |`,
		`| Git | \`${diff.before.git.sha}\` (${diff.before.git.branch}${diff.before.git.dirty ? ", dirty" : ""}) | \`${diff.after.git.sha}\` (${diff.after.git.branch}${diff.after.git.dirty ? ", dirty" : ""}) |`,
		`| Profile | \`${diff.before.profile.name}\` | \`${diff.after.profile.name}\` |`,
		`| Rounds | ${diff.before.rounds} | ${diff.after.rounds} |`,
		"",
		`**Summary**: ${diff.counts.regressed} regressed (${diff.counts.redline} redline), ${diff.counts.improved} improved, ${diff.counts.withinNoise} within noise (shared metrics: ${diff.metrics.length}).`,
	];

	if (diff.profileMismatch) {
		lines.push(
			"",
			"> **Warning**: Fixture profiles differ between before and after baselines. Interpret deltas with caution.",
		);
	}

	if (diff.redlines.length > 0) {
		lines.push(
			"",
			"## Redline Regressions (>5%, non-overlapping)",
			"",
			"| Metric | Unit | Before p50 | After p50 | Delta | Delta % |",
			"| --- | --- | ---: | ---: | ---: | ---: |",
			...diff.redlines.map(
				(entry) =>
					`| \`${entry.metric}\` | ${entry.unit} | ${formatNum(entry.beforeP50)} | ${formatNum(entry.afterP50)} | ${formatSigned(entry.deltaP50)} | ${formatSignedPct(entry.deltaPct)} |`,
			),
		);
	}

	if (diff.topRegressions.length > 0) {
		lines.push(
			"",
			"## Top Regressions",
			"",
			"| Metric | Unit | Before p50 | After p50 | Delta | Delta % |",
			"| --- | --- | ---: | ---: | ---: | ---: |",
			...diff.topRegressions.map(
				(entry) =>
					`| \`${entry.metric}\` | ${entry.unit} | ${formatNum(entry.beforeP50)} | ${formatNum(entry.afterP50)} | ${formatSigned(entry.deltaP50)} | ${formatSignedPct(entry.deltaPct)} |`,
			),
		);
	}

	if (diff.topImprovements.length > 0) {
		lines.push(
			"",
			"## Top Improvements",
			"",
			"| Metric | Unit | Before p50 | After p50 | Delta | Delta % |",
			"| --- | --- | ---: | ---: | ---: | ---: |",
			...diff.topImprovements.map(
				(entry) =>
					`| \`${entry.metric}\` | ${entry.unit} | ${formatNum(entry.beforeP50)} | ${formatNum(entry.afterP50)} | ${formatSigned(entry.deltaP50)} | ${formatSignedPct(entry.deltaPct)} |`,
			),
		);
	}

	if (diff.stageAttribution.length > 0) {
		lines.push("", "## Stage Attribution", "");
		for (const stage of diff.stageAttribution) {
			const header =
				stage.totalMetric !== null && stage.totalDeltaP50 !== null
					? `- **${stage.group}** (\`${stage.totalMetric}\` ${formatSigned(stage.totalDeltaP50)} ${stage.unit})`
					: `- **${stage.group}**`;
			lines.push(header);
			for (const contributor of stage.contributors) {
				const share =
					contributor.shareOfTotalDeltaPct === null
						? ""
						: ` (${contributor.shareOfTotalDeltaPct.toFixed(1)}% of total delta)`;
				lines.push(
					`  - \`${contributor.metric}\`: ${formatSigned(contributor.deltaP50)} ${stage.unit} (${formatSignedPct(contributor.deltaPct)})${share} [${contributor.verdict}]`,
				);
			}
		}
	}

	if (diff.bundleDelta !== null) {
		lines.push(
			"",
			"## Bundle Delta",
			"",
			`- JS raw: ${formatSignedBytes(diff.bundleDelta.jsBytesDelta)} (gzip: ${formatSignedBytes(diff.bundleDelta.jsGzipBytesDelta)})`,
			`- CSS raw: ${formatSignedBytes(diff.bundleDelta.cssBytesDelta)} (gzip: ${formatSignedBytes(diff.bundleDelta.cssGzipBytesDelta)})`,
		);
	}

	lines.push(
		"",
		"## All Shared Metrics",
		"",
		"| Metric | Unit | Before p50 | After p50 | Delta | Delta % | Before [min..max] | After [min..max] | Overlap | Verdict |",
		"| --- | --- | ---: | ---: | ---: | ---: | --- | --- | --- | --- |",
		...diff.metrics.map(
			(entry) =>
				`| \`${entry.metric}\` | ${entry.unit} | ${formatNum(entry.beforeP50)} | ${formatNum(entry.afterP50)} | ${formatSigned(entry.deltaP50)} | ${formatSignedPct(entry.deltaPct)} | ${formatRange(entry.beforeRange)} | ${formatRange(entry.afterRange)} | ${entry.rangesOverlap ? "yes" : "no"} | ${entry.verdict} |`,
		),
	);

	if (diff.onlyInBefore.length > 0) {
		lines.push("", "## Removed Metrics (only in before)", "");
		for (const metric of diff.onlyInBefore) lines.push(`- \`${metric}\``);
	}

	if (diff.onlyInAfter.length > 0) {
		lines.push("", "## Added Metrics (only in after)", "");
		for (const metric of diff.onlyInAfter) lines.push(`- \`${metric}\``);
	}

	return sanitizeText(`${lines.join("\n")}\n`);
};
