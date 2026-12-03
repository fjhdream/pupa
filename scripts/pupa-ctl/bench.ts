import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { arch, cpus, loadavg, platform } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { stopTestPostgres } from "../../src/server/test-postgres.ts";
import {
	diffLeakedProcesses,
	measureWebBundle,
	readGitMetadata,
	type ScenarioRoundResult,
	snapshotTrackedProcesses,
} from "./bench-collect.ts";
import {
	type DesktopBenchMode,
	type DesktopBenchResult,
	type DesktopBenchScenario,
	runDesktopBench,
} from "./bench-desktop.ts";
import {
	type FixtureProfile,
	resolveFixtureProfile,
} from "./bench-fixtures.ts";
import {
	BaselineReport,
	compareBaselines,
	evaluateSlo,
	formatBaselineMarkdown,
	formatDiffMarkdown,
	JS_GZIP_LIMIT_BYTES,
	type MetricSummary,
	sanitizeBaselineReport,
	summarizeSamples,
} from "./bench-report.ts";
import {
	runWebBench,
	type WebBenchResult,
	type WebScenario,
} from "./bench-web.ts";
import type { FlagName, Flags } from "./catalog.ts";
import { findLeakedSecrets, sanitizeText } from "./sanitize.ts";
import { repoRoot } from "./session.ts";

type BenchTarget = "web" | "desktop" | "all" | "bundle";
type DesktopModeFilter = "local" | "remote" | "both";

type BenchConfig = {
	target: BenchTarget;
	profile: FixtureProfile;
	rounds: number;
	label: string;
	outDir: string;
	desktopModes: readonly DesktopBenchMode[];
	webScenarios: readonly WebScenario[] | undefined;
	desktopScenarios: readonly DesktopBenchScenario[] | undefined;
	trace: boolean;
	pftrace: boolean;
	profileCpu: boolean;
	shellEnvProbe: boolean;
	realMainEntry: boolean;
	enforceSlo: boolean;
	enforceBundleSlo: boolean;
	json: boolean;
};

type RecordedArtifact = {
	kind: string;
	scenario: string;
	diskPath: string;
	reportPath: string;
};

class BenchInputError extends Error {}

const VALID_TARGETS = new Set<BenchTarget>(["web", "desktop", "all", "bundle"]);
const VALID_MODES = new Set<DesktopModeFilter>(["local", "remote", "both"]);
const VALID_SCENARIOS = new Set<WebScenario>(["cold", "stream", "switch"]);
const DESKTOP_SCENARIOS = new Set<DesktopBenchScenario>(["cold", "stream"]);

const pad2 = (value: number): string => String(value).padStart(2, "0");

const defaultLabel = (now = new Date()): string => {
	const date = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}`;
	const time = `${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
	return `bench-${date}-${time}`;
};

const stringFlag = (flags: Flags, name: FlagName): string | undefined => {
	const value = flags[name];
	return typeof value === "string" ? value : undefined;
};

const parseIntFlag = (
	flags: Flags,
	name: FlagName,
	bounds: { min: number; max?: number },
): number | undefined => {
	const raw = flags[name];
	if (raw === undefined) return undefined;
	const text = typeof raw === "string" ? raw.trim() : String(raw);
	if (typeof raw !== "string" || !/^\d+$/.test(text)) {
		const range =
			bounds.max === undefined
				? `>= ${bounds.min}`
				: `between ${bounds.min} and ${bounds.max}`;
		throw new BenchInputError(
			`Invalid --${name} "${text}": expected an integer ${range}.`,
		);
	}
	const parsed = Number(text);
	if (
		!Number.isSafeInteger(parsed) ||
		parsed < bounds.min ||
		(bounds.max !== undefined && parsed > bounds.max)
	) {
		const range =
			bounds.max === undefined
				? `>= ${bounds.min}`
				: `between ${bounds.min} and ${bounds.max}`;
		throw new BenchInputError(
			`Invalid --${name} "${text}": expected an integer ${range}.`,
		);
	}
	return parsed;
};

const parseTarget = (args: readonly string[]): BenchTarget => {
	if (args.length > 1) {
		throw new BenchInputError(
			`\`bench\` takes at most 1 target argument (web, desktop, all, or bundle) and got ${args.length}.`,
		);
	}
	const raw = args[0];
	if (raw === undefined) {
		return platform() === "darwin" ? "all" : "web";
	}
	if (!VALID_TARGETS.has(raw as BenchTarget)) {
		throw new BenchInputError(
			`Unknown bench target "${raw}". Expected one of: web, desktop, all, bundle.`,
		);
	}
	return raw as BenchTarget;
};

const parseModeFilter = (flags: Flags): readonly DesktopBenchMode[] => {
	const raw = stringFlag(flags, "mode") ?? "both";
	if (!VALID_MODES.has(raw as DesktopModeFilter)) {
		throw new BenchInputError(
			`Invalid --mode "${raw}". Expected one of: local, remote, both.`,
		);
	}
	if (raw === "local") return ["local"];
	if (raw === "remote") return ["remote"];
	return ["local", "remote"];
};

const parseScenarios = (
	flags: Flags,
	target: BenchTarget,
): {
	webScenarios: readonly WebScenario[] | undefined;
	desktopScenarios: readonly DesktopBenchScenario[] | undefined;
} => {
	const raw = stringFlag(flags, "scenarios");
	if (raw === undefined) {
		return { webScenarios: undefined, desktopScenarios: undefined };
	}
	const parts = raw
		.split(",")
		.map((part) => part.trim())
		.filter((part) => part !== "");
	if (parts.length === 0) {
		throw new BenchInputError(
			"Invalid --scenarios: expected a comma-separated subset of: cold, stream, switch.",
		);
	}
	const seen = new Set<WebScenario>();
	const parsed: WebScenario[] = [];
	for (const item of parts) {
		if (!VALID_SCENARIOS.has(item as WebScenario)) {
			throw new BenchInputError(
				`Invalid scenario "${item}" in --scenarios. Expected a comma-separated subset of: cold, stream, switch.`,
			);
		}
		const scenario = item as WebScenario;
		if (!seen.has(scenario)) {
			seen.add(scenario);
			parsed.push(scenario);
		}
	}
	const desktopOnly = parsed.filter((item): item is DesktopBenchScenario =>
		DESKTOP_SCENARIOS.has(item as DesktopBenchScenario),
	);
	if (target === "desktop" && desktopOnly.length !== parsed.length) {
		const unsupported = parsed.filter(
			(item) => !DESKTOP_SCENARIOS.has(item as DesktopBenchScenario),
		);
		throw new BenchInputError(
			`Desktop benchmark only supports scenarios: cold, stream (unsupported: ${unsupported.join(", ")}).`,
		);
	}
	return {
		webScenarios: parsed,
		desktopScenarios: desktopOnly,
	};
};

const parseLabel = (flags: Flags): string => {
	const raw = stringFlag(flags, "label");
	if (raw === undefined) return defaultLabel();
	const trimmed = raw.trim();
	if (
		trimmed === "" ||
		trimmed === "." ||
		trimmed === ".." ||
		/[\\/\0]/.test(trimmed) ||
		trimmed.includes("..")
	) {
		throw new BenchInputError(
			`Invalid --label "${raw}": must be a non-empty name without path separators or "..".`,
		);
	}
	return trimmed;
};

const parseOutDir = (flags: Flags, label: string): string => {
	const raw = stringFlag(flags, "out");
	if (raw === undefined) {
		return join(repoRoot, ".verify", "bench", label);
	}
	const trimmed = raw.trim();
	if (trimmed === "") {
		throw new BenchInputError("Invalid --out: path must be non-empty.");
	}
	return resolve(trimmed);
};

const parseBenchConfig = (
	args: readonly string[],
	flags: Flags,
): BenchConfig => {
	const target = parseTarget(args);
	if (target === "desktop" && platform() !== "darwin") {
		throw new BenchInputError(
			`Desktop benchmark requires macOS (darwin); current platform is ${platform()}. Run \`pupa-ctl bench web\` instead.`,
		);
	}
	const rounds = parseIntFlag(flags, "rounds", { min: 1 }) ?? 5;
	const label = parseLabel(flags);
	const outDir = parseOutDir(flags, label);
	const desktopModes = parseModeFilter(flags);
	const { webScenarios, desktopScenarios } = parseScenarios(flags, target);
	const presetName = stringFlag(flags, "profile") ?? "standard";
	const overrides: Partial<Omit<FixtureProfile, "name">> = {
		rooms: parseIntFlag(flags, "rooms", { min: 1, max: 32 }),
		messagesPerRoom: parseIntFlag(flags, "messages", { min: 1, max: 5000 }),
		completedRunsPerRoom: parseIntFlag(flags, "completed-runs", {
			min: 0,
			max: 100,
		}),
		stepsPerCompletedRun: parseIntFlag(flags, "run-steps", {
			min: 0,
			max: 500,
		}),
		streamingSteps: parseIntFlag(flags, "stream-steps", { min: 1, max: 2000 }),
		streamingIntervalMs: parseIntFlag(flags, "stream-interval", {
			min: 0,
			max: 1000,
		}),
		concurrentAgents: parseIntFlag(flags, "agents", { min: 1, max: 8 }),
	};
	let profile: FixtureProfile;
	try {
		profile = resolveFixtureProfile(presetName, overrides);
	} catch (error) {
		throw new BenchInputError(formatError(error));
	}
	return {
		target,
		profile,
		rounds,
		label,
		outDir,
		desktopModes,
		webScenarios,
		desktopScenarios,
		trace: flags.trace === true,
		pftrace: flags.pftrace === true,
		profileCpu: flags["profile-cpu"] === true,
		shellEnvProbe: flags["shell-env-probe"] === true,
		realMainEntry: flags["real-main"] === true,
		enforceSlo: flags["enforce-slo"] === true,
		enforceBundleSlo: flags["enforce-bundle-slo"] === true,
		json: flags.json === true,
	};
};

const formatError = (error: unknown): string => {
	if (error instanceof z.ZodError) {
		return sanitizeText(
			error.issues
				.map((issue) =>
					issue.path.length > 0
						? `${issue.path.join(".")}: ${issue.message}`
						: issue.message,
				)
				.join("; "),
		);
	}
	return sanitizeText(error instanceof Error ? error.message : String(error));
};

const readElectronVersion = (): string | null => {
	const pkgPath = join(repoRoot, "node_modules/electron/package.json");
	try {
		const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as {
			version?: unknown;
		};
		return typeof parsed.version === "string" && parsed.version !== ""
			? parsed.version
			: null;
	} catch {
		return null;
	}
};

const displayPath = (filePath: string): string => {
	const rel = relative(repoRoot, filePath);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)
		? rel
		: filePath;
};

const reportArtifactPath = (outDir: string, diskPath: string): string => {
	const rel = relative(outDir, diskPath);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)
		? rel
		: diskPath;
};

const writeFileAtomic = (filePath: string, content: string): void => {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		writeFileSync(tmpPath, content, "utf8");
		renameSync(tmpPath, filePath);
	} catch (error) {
		rmSync(tmpPath, { force: true });
		throw error;
	}
};

const aggregateRounds = (
	rounds: number,
	webRounds: readonly ScenarioRoundResult[],
	desktopRounds: readonly ScenarioRoundResult[],
): {
	metrics: Record<string, MetricSummary>;
	units: Record<string, string>;
	rawRounds: Array<Record<string, unknown>>;
} => {
	const samplesByMetric = new Map<string, number[]>();
	const units: Record<string, string> = {};

	for (const roundResult of [...webRounds, ...desktopRounds]) {
		for (const [key, value] of Object.entries(roundResult.metrics)) {
			if (!Number.isFinite(value)) continue;
			const bucket = samplesByMetric.get(key) ?? [];
			bucket.push(value);
			samplesByMetric.set(key, bucket);
		}
		for (const [key, unit] of Object.entries(roundResult.units)) {
			if (unit !== "" && units[key] === undefined) {
				units[key] = unit;
			}
		}
	}

	const metrics: Record<string, MetricSummary> = {};
	for (const key of [...samplesByMetric.keys()].sort()) {
		const values = samplesByMetric.get(key);
		if (values !== undefined && values.length > 0) {
			metrics[key] = summarizeSamples(values);
		}
	}

	const rawRounds: Array<Record<string, unknown>> = [];
	for (let round = 1; round <= rounds; round += 1) {
		const webRound = webRounds.find((entry) => entry.round === round);
		const desktopRound = desktopRounds.find((entry) => entry.round === round);
		const mergedDetail: Record<string, unknown> = {
			...(webRound?.detail === undefined ? {} : { web: webRound.detail }),
			...(desktopRound?.detail === undefined
				? {}
				: { desktop: desktopRound.detail }),
		};
		rawRounds.push({
			round,
			metrics: {
				...(webRound?.metrics ?? {}),
				...(desktopRound?.metrics ?? {}),
			},
			units: {
				...(webRound?.units ?? {}),
				...(desktopRound?.units ?? {}),
			},
			errors: [...(webRound?.errors ?? []), ...(desktopRound?.errors ?? [])],
			...(Object.keys(mergedDetail).length > 0 ? { detail: mergedDetail } : {}),
		});
	}

	return { metrics, units, rawRounds };
};

const scanArtifactSecrets = (
	artifacts: readonly RecordedArtifact[],
): string[] => {
	const findings: string[] = [];
	for (const artifact of artifacts) {
		const lower = artifact.diskPath.toLowerCase();
		if (!lower.endsWith(".json") && !lower.endsWith(".cpuprofile")) continue;
		if (!existsSync(artifact.diskPath)) continue;
		const content = readFileSync(artifact.diskPath, "utf8");
		for (const leak of findLeakedSecrets(content)) {
			findings.push(`${artifact.reportPath}: ${leak}`);
		}
	}
	return findings;
};

const resolveProdBuildVerified = (
	webResult: WebBenchResult | undefined,
	desktopResult: DesktopBenchResult | undefined,
): boolean | null => {
	if (webResult !== undefined && desktopResult !== undefined) {
		return webResult.prodBuildVerified && desktopResult.prodBuildVerified;
	}
	if (webResult !== undefined) return webResult.prodBuildVerified;
	if (desktopResult !== undefined) return desktopResult.prodBuildVerified;
	return null;
};

const readBaselineFile = (filePath: string): BaselineReport => {
	const resolved = resolve(filePath);
	let rawText: string;
	try {
		rawText = readFileSync(resolved, "utf8");
	} catch (error) {
		throw new BenchInputError(
			`Could not read baseline file "${filePath}": ${formatError(error)}`,
		);
	}
	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(rawText);
	} catch (error) {
		throw new BenchInputError(
			`Baseline file "${filePath}" is not valid JSON: ${formatError(error)}`,
		);
	}
	const validated = BaselineReport.safeParse(parsedJson);
	if (!validated.success) {
		throw new BenchInputError(
			`Baseline file "${filePath}" does not match BaselineReport v1: ${formatError(validated.error)}`,
		);
	}
	return validated.data;
};

export const runBenchCommand = async (
	args: readonly string[],
	flags: Flags,
): Promise<number> => {
	let config: BenchConfig;
	try {
		config = parseBenchConfig(args, flags);
	} catch (error) {
		process.stderr.write(`${formatError(error)}\n`);
		return 1;
	}

	const webRoot = join(repoRoot, "dist/web");
	let bundle: ReturnType<typeof measureWebBundle>;
	try {
		bundle = measureWebBundle(webRoot);
	} catch (error) {
		process.stderr.write(`${formatError(error)}\n`);
		return 1;
	}

	const onProgress = (line: string) => {
		process.stderr.write(`${sanitizeText(line)}\n`);
	};

	const runWeb = config.target === "web" || config.target === "all";
	const desktopRequested =
		config.target === "desktop" || config.target === "all";
	const runDesktop =
		desktopRequested &&
		platform() === "darwin" &&
		(config.desktopScenarios === undefined ||
			config.desktopScenarios.length > 0);
	if (config.target === "all" && platform() !== "darwin") {
		onProgress(
			`[bench] skipping desktop target on ${platform()} (macOS required)`,
		);
	}

	const artifactsDir = join(config.outDir, "artifacts");
	const procsBefore = snapshotTrackedProcesses();
	let webResult: WebBenchResult | undefined;
	let desktopResult: DesktopBenchResult | undefined;
	const errors: string[] = [];

	try {
		if (runWeb) {
			try {
				webResult = await runWebBench({
					profile: config.profile,
					rounds: config.rounds,
					webRoot,
					artifactsDir,
					trace: config.trace,
					profileCpu: config.profileCpu,
					scenarios: config.webScenarios,
					managePostgres: false,
					onProgress,
				});
			} catch (error) {
				errors.push(`[web] ${formatError(error)}`);
			}
		}

		if (runDesktop) {
			try {
				desktopResult = await runDesktopBench({
					profile: config.profile,
					rounds: config.rounds,
					modes: config.desktopModes,
					scenarios: config.desktopScenarios,
					webRoot,
					artifactsDir,
					trace: config.trace,
					pftrace: config.pftrace,
					profileCpu: config.profileCpu,
					shellEnvProbe: config.shellEnvProbe,
					realMainEntry: config.realMainEntry,
					managePostgres: false,
					onProgress,
				});
			} catch (error) {
				errors.push(`[desktop] ${formatError(error)}`);
			}
		}
	} finally {
		await stopTestPostgres().catch(() => undefined);
	}

	if (runWeb || runDesktop) {
		await delay(300);
	}
	const procsAfter = snapshotTrackedProcesses();
	const residualProcesses = diffLeakedProcesses(procsBefore, procsAfter);

	const allErrors = [
		...errors,
		...(webResult?.errors ?? []),
		...(desktopResult?.errors ?? []),
	];
	const recordedArtifacts: RecordedArtifact[] = [
		...(webResult?.artifacts ?? []),
		...(desktopResult?.artifacts ?? []),
	].map((artifact) => ({
		kind: artifact.kind,
		scenario: artifact.scenario,
		diskPath: artifact.path,
		reportPath: reportArtifactPath(config.outDir, artifact.path),
	}));

	const { metrics, units, rawRounds } = aggregateRounds(
		config.rounds,
		webResult?.rounds ?? [],
		desktopResult?.rounds ?? [],
	);

	const rawLoad = loadavg();
	const hostLoadAvg: [number, number, number] = [
		rawLoad[0] ?? 0,
		rawLoad[1] ?? 0,
		rawLoad[2] ?? 0,
	];

	const rawReport = BaselineReport.parse({
		schemaVersion: 1,
		label: config.label,
		createdAt: new Date().toISOString(),
		git: readGitMetadata(repoRoot),
		host: {
			platform: platform(),
			arch: arch(),
			cpus: cpus().length,
			loadAvg: hostLoadAvg,
			nodeVersion: process.version,
			electronVersion: readElectronVersion(),
		},
		profile: config.profile,
		rounds: config.rounds,
		bundle,
		metrics,
		units,
		rawRounds,
		artifacts: recordedArtifacts.map(({ kind, scenario, reportPath }) => ({
			kind,
			scenario,
			path: reportPath,
		})),
		checks: {
			prodBuildVerified: resolveProdBuildVerified(webResult, desktopResult),
			errors: allErrors,
			residualProcesses,
			secretLeaks: [],
		},
	});

	let report = sanitizeBaselineReport(rawReport);
	const slo = evaluateSlo(report);
	report = BaselineReport.parse({ ...report, slo });
	const baselinePath = join(config.outDir, "baseline.json");
	const reportPath = join(config.outDir, "report.md");

	let serializedJson = `${JSON.stringify(report, null, 2)}\n`;
	let renderedMarkdown = formatBaselineMarkdown(report);
	const detectedLeaks = [
		...report.checks.secretLeaks,
		...findLeakedSecrets(serializedJson).map(
			(leak) => `baseline.json: ${leak}`,
		),
		...findLeakedSecrets(renderedMarkdown).map((leak) => `report.md: ${leak}`),
		...scanArtifactSecrets(recordedArtifacts),
	];
	const uniqueLeaks = [...new Set(detectedLeaks)];

	if (uniqueLeaks.length !== report.checks.secretLeaks.length) {
		report = BaselineReport.parse({
			...report,
			checks: {
				...report.checks,
				secretLeaks: uniqueLeaks,
			},
		});
		serializedJson = `${JSON.stringify(report, null, 2)}\n`;
		renderedMarkdown = formatBaselineMarkdown(report);
	}

	writeFileAtomic(baselinePath, serializedJson);
	writeFileAtomic(reportPath, renderedMarkdown);

	const postWriteLeaks = [
		...findLeakedSecrets(readFileSync(baselinePath, "utf8")).map(
			(leak) => `baseline.json: ${leak}`,
		),
		...findLeakedSecrets(readFileSync(reportPath, "utf8")).map(
			(leak) => `report.md: ${leak}`,
		),
	];
	const finalLeaks = [
		...new Set([...report.checks.secretLeaks, ...postWriteLeaks]),
	];
	if (finalLeaks.length !== report.checks.secretLeaks.length) {
		report = BaselineReport.parse({
			...report,
			checks: {
				...report.checks,
				secretLeaks: finalLeaks,
			},
		});
		serializedJson = `${JSON.stringify(report, null, 2)}\n`;
		renderedMarkdown = formatBaselineMarkdown(report);
		writeFileAtomic(baselinePath, serializedJson);
		writeFileAtomic(reportPath, renderedMarkdown);
	}

	if (config.json) {
		process.stdout.write(serializedJson);
	} else {
		process.stdout.write(renderedMarkdown);
		process.stdout.write(
			`\nSaved:\n- ${displayPath(baselinePath)}\n- ${displayPath(reportPath)}\n`,
		);
	}

	const bundleSloOk =
		!config.enforceBundleSlo || bundle.jsGzipBytes <= JS_GZIP_LIMIT_BYTES;
	const sloOk = !config.enforceSlo || slo.passed;
	const ok =
		report.checks.errors.length === 0 &&
		report.checks.prodBuildVerified !== false &&
		report.checks.residualProcesses.length === 0 &&
		report.checks.secretLeaks.length === 0 &&
		bundleSloOk &&
		sloOk;

	if (!ok) {
		if (report.checks.residualProcesses.length > 0) {
			process.stderr.write(
				`Residual processes detected:\n${report.checks.residualProcesses.map((item) => `- ${item}`).join("\n")}\n`,
			);
		}
		if (report.checks.secretLeaks.length > 0) {
			process.stderr.write(
				`Secret leaks detected:\n${report.checks.secretLeaks.map((item) => `- ${item}`).join("\n")}\n`,
			);
		}
		if (!bundleSloOk) {
			process.stderr.write(
				`Bundle JS gzip (${bundle.jsGzipBytes} B) exceeds SLO limit (${JS_GZIP_LIMIT_BYTES} B).\n`,
			);
		}
		if (!sloOk) {
			const failedSlo = slo.checks
				.filter((entry) => entry.status === "fail")
				.map(
					(entry) =>
						`- ${entry.metric}: ${entry.actual} ${entry.unit} > ${entry.limit} ${entry.unit}`,
				);
			process.stderr.write(`SLO check failed:\n${failedSlo.join("\n")}\n`);
		}
	}

	return ok ? 0 : 1;
};

export const runBenchDiffCommand = async (
	args: readonly string[],
	flags: Flags,
): Promise<number> => {
	try {
		if (args.length !== 2) {
			throw new BenchInputError(
				`\`bench-diff\` takes 2 arguments (<before.json> <after.json>) and got ${args.length}.`,
			);
		}
		const [beforePath, afterPath] = args;
		if (beforePath === undefined || afterPath === undefined) {
			throw new BenchInputError(
				"`bench-diff` requires <before.json> and <after.json>.",
			);
		}
		const before = readBaselineFile(beforePath);
		const after = readBaselineFile(afterPath);
		const diff = compareBaselines(before, after);
		const markdown = formatDiffMarkdown(diff);

		const rawOut = stringFlag(flags, "out");
		if (rawOut !== undefined) {
			const trimmed = rawOut.trim();
			if (trimmed === "") {
				throw new BenchInputError("Invalid --out: path must be non-empty.");
			}
			writeFileAtomic(resolve(trimmed), markdown);
		}

		if (flags.json === true) {
			process.stdout.write(`${JSON.stringify(diff, null, 2)}\n`);
		} else {
			process.stdout.write(markdown);
		}
		if (flags["enforce-redline"] === true && diff.counts.redline > 0) {
			const items = diff.redlines
				.map(
					(entry) =>
						`- ${entry.metric}: ${entry.beforeP50} -> ${entry.afterP50} ${entry.unit} (${entry.deltaPct.toFixed(1)}%)`,
				)
				.join("\n");
			process.stderr.write(
				`Redline regressions (>5%, non-overlapping) detected:\n${items}\n`,
			);
			return 1;
		}
		return 0;
	} catch (error) {
		process.stderr.write(`${formatError(error)}\n`);
		return 1;
	}
};
