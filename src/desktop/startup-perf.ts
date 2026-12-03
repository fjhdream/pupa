import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";

export type DesktopMilestoneName =
	| "entry"
	| "single_instance_lock"
	| "shell_env_start"
	| "shell_env_done"
	| "config_loaded"
	| "choice_resolved"
	| "open_data_start"
	| "start_local_done"
	| "app_ready"
	| "window_created"
	| "load_url_start"
	| "ready_to_show"
	| "did_finish_load"
	| "renderer_interactive";

export type ProcessMetricSnapshot = {
	pid: number;
	type: string;
	name?: string;
	workingSetKB: number;
	peakWorkingSetKB: number;
	cumulativeCpuSec: number;
};

export type DesktopStartupSummary = {
	mode: "this-computer" | "server" | "unknown";
	shellEnvMode: "inherited" | "probed" | "failed" | "unknown";
	spawnEpochMs: number | null;
	entryEpochMs: number;
	milestonesMs: Partial<Record<DesktopMilestoneName, number>>;
	phasesMs: Partial<
		Record<
			| "preEntry"
			| "shellEnv"
			| "startLocal"
			| "appReadyWait"
			| "windowCreate"
			| "loadToReadyToShow"
			| "readyToShowToInteractive"
			| "totalToReadyToShow"
			| "totalToInteractive",
			number
		>
	>;
	appMetricsAtReady?: ProcessMetricSnapshot[];
	webPerf?: Record<string, unknown>;
};

export const parseSpawnEpoch = (raw: string | undefined): number | null => {
	if (raw === undefined) return null;
	const trimmed = raw.trim();
	if (trimmed === "") return null;
	const parsed = Number(trimmed);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

export const createStartupPerf = (options?: {
	spawnEpochMs?: number | null;
	now?: () => number;
	epochNow?: () => number;
}) => {
	const now = options?.now ?? (() => performance.now());
	const epochNow = options?.epochNow ?? (() => Date.now());
	const spawnEpochMs =
		typeof options?.spawnEpochMs === "number" &&
		Number.isFinite(options.spawnEpochMs)
			? options.spawnEpochMs
			: null;
	const entryEpochMs = epochNow();
	const entryPerfMs = now();
	const originOffsetMs =
		spawnEpochMs !== null ? Math.max(0, entryEpochMs - spawnEpochMs) : 0;

	let mode: DesktopStartupSummary["mode"] = "unknown";
	let shellEnvMode: DesktopStartupSummary["shellEnvMode"] = "unknown";
	const milestonesMs: Partial<Record<DesktopMilestoneName, number>> = {};
	let appMetricsAtReady: ProcessMetricSnapshot[] | undefined;
	let webPerf: Record<string, unknown> | undefined;

	const mark = (name: DesktopMilestoneName): number => {
		const existing = milestonesMs[name];
		if (existing !== undefined) return existing;
		const elapsed = originOffsetMs + (now() - entryPerfMs);
		milestonesMs[name] = elapsed;
		return elapsed;
	};

	const setMode = (next: "this-computer" | "server"): void => {
		mode = next;
	};

	const setShellEnvMode = (next: "inherited" | "probed" | "failed"): void => {
		shellEnvMode = next;
	};

	const setAppMetrics = (metrics: ProcessMetricSnapshot[]): void => {
		appMetricsAtReady = metrics.map((metric) => ({ ...metric }));
	};

	const setWebPerf = (next: Record<string, unknown>): void => {
		webPerf = { ...next };
	};

	const summary = (): DesktopStartupSummary => {
		const phasesMs: DesktopStartupSummary["phasesMs"] = {};
		const span = (
			key: keyof DesktopStartupSummary["phasesMs"],
			start: number | undefined,
			end: number | undefined,
		) => {
			if (start !== undefined && end !== undefined) {
				phasesMs[key] = Math.max(0, end - start);
			}
		};

		if (spawnEpochMs !== null) {
			phasesMs.preEntry = Math.max(0, entryEpochMs - spawnEpochMs);
		}
		span("shellEnv", milestonesMs.shell_env_start, milestonesMs.shell_env_done);
		span(
			"startLocal",
			milestonesMs.open_data_start,
			milestonesMs.start_local_done,
		);
		span(
			"appReadyWait",
			milestonesMs.start_local_done ?? milestonesMs.open_data_start,
			milestonesMs.app_ready,
		);
		span("windowCreate", milestonesMs.app_ready, milestonesMs.window_created);
		span(
			"loadToReadyToShow",
			milestonesMs.load_url_start,
			milestonesMs.ready_to_show,
		);
		span(
			"readyToShowToInteractive",
			milestonesMs.ready_to_show,
			milestonesMs.renderer_interactive,
		);
		if (milestonesMs.ready_to_show !== undefined) {
			phasesMs.totalToReadyToShow = milestonesMs.ready_to_show;
		}
		if (milestonesMs.renderer_interactive !== undefined) {
			phasesMs.totalToInteractive = milestonesMs.renderer_interactive;
		}

		return {
			mode,
			shellEnvMode,
			spawnEpochMs,
			entryEpochMs,
			milestonesMs: { ...milestonesMs },
			phasesMs,
			...(appMetricsAtReady === undefined
				? {}
				: {
						appMetricsAtReady: appMetricsAtReady.map((metric) => ({
							...metric,
						})),
					}),
			...(webPerf === undefined ? {} : { webPerf: { ...webPerf } }),
		};
	};

	const writeSummaryFile = (filePath: string): void => {
		mkdirSync(dirname(filePath), { recursive: true });
		const tmpPath = `${filePath}.tmp`;
		writeFileSync(tmpPath, `${JSON.stringify(summary(), null, 2)}\n`, "utf8");
		renameSync(tmpPath, filePath);
	};

	return {
		mark,
		setMode,
		setShellEnvMode,
		setAppMetrics,
		setWebPerf,
		summary,
		writeSummaryFile,
	};
};

export type StartupPerf = ReturnType<typeof createStartupPerf>;
