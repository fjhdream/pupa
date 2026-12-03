import { type ChildProcess, spawn } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import {
	_electron,
	type CDPSession,
	type ElectronApplication,
	type Page,
} from "@playwright/test";
import { z } from "zod";
import {
	contractHeader,
	contractVersion,
} from "../../packages/contract/src/version.ts";
import {
	MachineList,
	paths,
	Session,
} from "../../packages/contract/src/web-api.ts";
import { sessionPartition } from "../../src/desktop/session-partition.ts";
import type {
	DesktopStartupSummary,
	ProcessMetricSnapshot,
} from "../../src/desktop/startup-perf.ts";
import {
	createTestDatabase,
	stopTestPostgres,
} from "../../src/server/test-postgres.ts";
import {
	DEFAULT_TRACE_CATEGORIES,
	readCdpPerfCounters,
	readWebPerfSnapshot,
	resetWebPerfPhases,
	type ScenarioRoundResult,
	startCdpCpuProfile,
	startCdpTrace,
	startJankMonitors,
	stopJankMonitors,
	type TraceSummary,
	verifyProdBuildOnPage,
} from "./bench-collect.ts";
import {
	FixtureProfile,
	type SeededDataset,
	seedPostgresDatabase,
	seedSqliteFile,
} from "./bench-fixtures.ts";
import { sanitizeJsonValue, sanitizeText } from "./sanitize.ts";
import { repoRoot } from "./session.ts";

export type DesktopBenchMode = "local" | "remote";
export type DesktopBenchScenario = "cold" | "stream";

export type DesktopBenchOptions = {
	profile: FixtureProfile;
	rounds: number;
	modes?: readonly DesktopBenchMode[];
	scenarios?: readonly DesktopBenchScenario[];
	webRoot?: string;
	artifactsDir?: string;
	trace?: boolean;
	pftrace?: boolean;
	profileCpu?: boolean;
	shellEnvProbe?: boolean;
	realMainEntry?: boolean;
	managePostgres?: boolean;
	onProgress?: (line: string) => void;
};

export type DesktopBenchResult = {
	rounds: ScenarioRoundResult[];
	prodBuildVerified: boolean;
	artifacts: Array<{ kind: string; scenario: string; path: string }>;
	errors: string[];
};

const ProcessMetricSnapshotSchema = z.object({
	pid: z.number(),
	type: z.string(),
	name: z.string().optional(),
	workingSetKB: z.number(),
	peakWorkingSetKB: z.number(),
	cumulativeCpuSec: z.number(),
});

const DesktopStartupSummarySchema = z.object({
	mode: z.enum(["this-computer", "server", "unknown"]),
	shellEnvMode: z.enum(["inherited", "probed", "failed", "unknown"]),
	spawnEpochMs: z.number().nullable(),
	entryEpochMs: z.number(),
	milestonesMs: z.record(z.string(), z.number().optional()),
	phasesMs: z.object({
		preEntry: z.number().optional(),
		shellEnv: z.number().optional(),
		startLocal: z.number().optional(),
		appReadyWait: z.number().optional(),
		windowCreate: z.number().optional(),
		loadToReadyToShow: z.number().optional(),
		readyToShowToInteractive: z.number().optional(),
		totalToReadyToShow: z.number().optional(),
		totalToInteractive: z.number().optional(),
	}),
	appMetricsAtReady: z.array(ProcessMetricSnapshotSchema).optional(),
	webPerf: z.record(z.string(), z.unknown()).optional(),
});

const BenchServerReadySchema = z.object({
	url: z.string().url(),
	pid: z.number().int().positive(),
});

type RunDomStats = {
	succeededRuns: number;
	failedRuns: number;
	cancelledRuns: number;
	activeGroups: number;
	agentReplies: number;
};

type RemoteServerHandle = {
	url: string;
	pid: number;
	child: ChildProcess;
	stop: () => Promise<void>;
};

type RoleTotals = {
	main: number;
	renderer: number;
	gpu: number;
	total: number;
};

const COLD_EXIT_TIMEOUT_MS = 25_000;
const WINDOW_TIMEOUT_MS = 25_000;
const SERVER_START_TIMEOUT_MS = 20_000;
const MACHINE_READY_TIMEOUT_MS = 20_000;
const ROOM_READY_TIMEOUT_MS = 45_000;
const APP_METRICS_SAMPLE_MS = 250;

const benchDesktopEntry = join(
	repoRoot,
	"scripts/pupa-ctl/bench-desktop-entry.ts",
);
const realDesktopEntry = join(repoRoot, "src/desktop/main.ts");
const benchServerEntry = join(
	repoRoot,
	"scripts/pupa-ctl/bench-server-entry.ts",
);

const strippedEnvKeys = new Set([
	"PUPA_DATA_DIR",
	"DATABASE_URL",
	"PORT",
	"PUPA_HOST",
	"PUPA_PUBLIC_URL",
	"PUPA_WEB_DIR",
	"PUPA_PERF_OUT",
	"PUPA_PERF_EXIT_AFTER_INTERACTIVE",
	"PUPA_BENCH_SPAWN_MS",
	"PUPA_BENCH_SHOW",
	"PUPA_BENCH_STEPS",
	"PUPA_BENCH_INTERVAL_MS",
	"PUPA_BENCH_WEB_DIR",
	"PUPA_BENCH_LOG",
]);

const templateSkipNames = new Set([
	"SingletonLock",
	"SingletonSocket",
	"SingletonCookie",
	"logs",
]);

const resolveElectronBinary = (): string => {
	const requireFromRoot = createRequire(join(repoRoot, "package.json"));
	const binary: unknown = requireFromRoot("electron");
	if (typeof binary !== "string" || binary.trim() === "") {
		throw new Error("Could not resolve Electron executable path.");
	}
	return binary;
};

const buildCleanEnv = (options: {
	shellEnvProbe: boolean;
	extra?: Record<string, string>;
}): Record<string, string> => {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value === undefined || strippedEnvKeys.has(key)) continue;
		if (key === "SHLVL") continue;
		env[key] = value;
	}
	if (!options.shellEnvProbe) {
		env.SHLVL = "1";
	}
	if (options.extra !== undefined) {
		Object.assign(env, options.extra);
	}
	return env;
};

const safeRmDir = (dir: string): void => {
	try {
		rmSync(dir, {
			recursive: true,
			force: true,
			maxRetries: 15,
			retryDelay: 50,
		});
	} catch {}
};

const formatError = (error: unknown): string =>
	sanitizeText(error instanceof Error ? error.message : String(error));

const hasBuiltWebAssets = (webRoot: string): boolean => {
	if (!existsSync(join(webRoot, "index.html"))) return false;
	const assetsDir = join(webRoot, "assets");
	if (!existsSync(assetsDir)) return false;
	return readdirSync(assetsDir).some((entry) => entry.endsWith(".js"));
};

const recordMetrics = (
	metrics: Record<string, number>,
	units: Record<string, string>,
	prefix: string,
	entries: ReadonlyArray<
		readonly [leaf: string, value: number | undefined, unit: string]
	>,
): void => {
	for (const [leaf, value, unit] of entries) {
		if (value === undefined || !Number.isFinite(value)) continue;
		const key = `${prefix}.${leaf}`;
		metrics[key] = value;
		units[key] = unit;
	}
};

const summarizeRssByRole = (
	metrics: readonly ProcessMetricSnapshot[],
): RoleTotals => {
	let main = 0;
	let renderer = 0;
	let gpu = 0;
	let total = 0;
	for (const entry of metrics) {
		const mb = Math.max(0, entry.workingSetKB / 1024);
		total += mb;
		if (entry.type === "Browser") main += mb;
		else if (entry.type === "Tab") renderer += mb;
		else if (entry.type === "GPU") gpu += mb;
	}
	return { main, renderer, gpu, total };
};

const computeStreamProcessStats = (
	before: readonly ProcessMetricSnapshot[],
	samples: readonly (readonly ProcessMetricSnapshot[])[],
	after: readonly ProcessMetricSnapshot[],
	durationMs: number,
): { cpuPct: RoleTotals; peakRssMb: RoleTotals } => {
	const allSnapshots = [before, ...samples, after];
	const peakRssMb: RoleTotals = { main: 0, renderer: 0, gpu: 0, total: 0 };
	const startCpuByPid = new Map<number, number>();
	for (const entry of before) {
		startCpuByPid.set(entry.pid, Math.max(0, entry.cumulativeCpuSec));
	}

	const maxCpuByPid = new Map<number, { type: string; cpuSec: number }>();
	for (const snapshot of allSnapshots) {
		const rss = summarizeRssByRole(snapshot);
		peakRssMb.main = Math.max(peakRssMb.main, rss.main);
		peakRssMb.renderer = Math.max(peakRssMb.renderer, rss.renderer);
		peakRssMb.gpu = Math.max(peakRssMb.gpu, rss.gpu);
		peakRssMb.total = Math.max(peakRssMb.total, rss.total);

		for (const entry of snapshot) {
			const cpuSec = Math.max(0, entry.cumulativeCpuSec);
			const existing = maxCpuByPid.get(entry.pid);
			if (existing === undefined || cpuSec > existing.cpuSec) {
				maxCpuByPid.set(entry.pid, { type: entry.type, cpuSec });
			}
		}
	}

	const durationSec = Math.max(0.001, durationMs / 1000);
	let mainDeltaSec = 0;
	let rendererDeltaSec = 0;
	let gpuDeltaSec = 0;
	let totalDeltaSec = 0;
	for (const [pid, { type, cpuSec }] of maxCpuByPid) {
		const startSec = startCpuByPid.get(pid) ?? 0;
		const deltaSec = Math.max(0, cpuSec - startSec);
		totalDeltaSec += deltaSec;
		if (type === "Browser") mainDeltaSec += deltaSec;
		else if (type === "Tab") rendererDeltaSec += deltaSec;
		else if (type === "GPU") gpuDeltaSec += deltaSec;
	}

	return {
		cpuPct: {
			main: (mainDeltaSec / durationSec) * 100,
			renderer: (rendererDeltaSec / durationSec) * 100,
			gpu: (gpuDeltaSec / durationSec) * 100,
			total: (totalDeltaSec / durationSec) * 100,
		},
		peakRssMb,
	};
};

const waitForChildExit = async (
	child: ChildProcess,
	timeoutMs: number,
): Promise<{ code: number | null; signal: NodeJS.Signals | null } | null> => {
	if (child.exitCode !== null || child.signalCode !== null) {
		return { code: child.exitCode, signal: child.signalCode };
	}
	return await new Promise((resolve) => {
		const timer = setTimeout(() => {
			child.off("exit", onExit);
			resolve(null);
		}, timeoutMs);
		const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
			clearTimeout(timer);
			resolve({ code, signal });
		};
		child.once("exit", onExit);
	});
};

const terminateChild = async (
	child: ChildProcess,
	graceMs = 3_000,
): Promise<void> => {
	if (child.exitCode !== null || child.signalCode !== null) return;
	try {
		child.kill("SIGTERM");
	} catch {
		return;
	}
	const exited = await waitForChildExit(child, graceMs);
	if (exited !== null) return;
	try {
		child.kill("SIGKILL");
	} catch {
		return;
	}
	await waitForChildExit(child, 2_000);
};

const closeElectronApp = async (app: ElectronApplication): Promise<void> => {
	const child = app.process();
	if (child.exitCode !== null || child.signalCode !== null) return;
	const closed = await Promise.race([
		app
			.close()
			.then(() => true)
			.catch(() => false),
		delay(6_000).then(() => false),
	]);
	if (!closed) {
		await terminateChild(child, 2_000);
	} else if (child.exitCode === null && child.signalCode === null) {
		await waitForChildExit(child, 2_000);
		if (child.exitCode === null && child.signalCode === null) {
			await terminateChild(child, 1_000);
		}
	}
};

const startRemoteBenchServer = async (options: {
	databaseUrl: string;
	webRoot: string;
	profile: FixtureProfile;
}): Promise<RemoteServerHandle> => {
	const env = buildCleanEnv({
		shellEnvProbe: false,
		extra: {
			DATABASE_URL: options.databaseUrl,
		},
	});
	const child = spawn(
		process.execPath,
		[
			benchServerEntry,
			"--web-dir",
			options.webRoot,
			"--port",
			"0",
			"--steps",
			String(options.profile.streamingSteps),
			"--interval-ms",
			String(options.profile.streamingIntervalMs),
		],
		{
			cwd: repoRoot,
			env,
			stdio: ["ignore", "pipe", "pipe"],
		},
	);

	let stderrTail = "";
	child.stderr?.on("data", (chunk: Buffer) => {
		stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-2000);
	});

	let readyLine: string;
	try {
		readyLine = await new Promise<string>((resolve, reject) => {
			let buffer = "";
			const timer = setTimeout(() => {
				cleanup();
				reject(
					new Error(
						`Timed out waiting for bench-server-entry.ts (${SERVER_START_TIMEOUT_MS}ms). stderr: ${sanitizeText(stderrTail)}`,
					),
				);
			}, SERVER_START_TIMEOUT_MS);
			const cleanup = () => {
				clearTimeout(timer);
				child.stdout?.off("data", onData);
				child.off("exit", onExit);
				child.off("error", onError);
			};
			const onData = (chunk: Buffer) => {
				buffer += chunk.toString("utf8");
				const nl = buffer.indexOf("\n");
				if (nl !== -1) {
					const line = buffer.slice(0, nl).trim();
					cleanup();
					resolve(line);
				}
			};
			const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
				cleanup();
				reject(
					new Error(
						`bench-server-entry.ts exited before ready (code=${code}, signal=${signal}). stderr: ${sanitizeText(stderrTail)}`,
					),
				);
			};
			const onError = (error: Error) => {
				cleanup();
				reject(error);
			};
			child.stdout?.on("data", onData);
			child.once("exit", onExit);
			child.once("error", onError);
		});
	} catch (error) {
		await terminateChild(child);
		throw error;
	}

	const parsed = BenchServerReadySchema.parse(JSON.parse(readyLine));
	return {
		url: parsed.url,
		pid: parsed.pid,
		child,
		stop: async () => {
			await terminateChild(child, 5_000);
		},
	};
};

const writeDataChoice = (
	profileDir: string,
	choice: { data: "this-computer" } | { data: "server"; serverUrl: string },
): void => {
	mkdirSync(profileDir, { recursive: true });
	writeFileSync(
		join(profileDir, "data-choice.json"),
		`${JSON.stringify(choice)}\n`,
		"utf8",
	);
};

const injectRemoteSessionCookie = async (
	app: ElectronApplication,
	serverUrl: string,
	sessionToken: string,
): Promise<void> => {
	const partition = sessionPartition({ data: "server", serverUrl });
	const expirationDate = Math.floor(Date.now() / 1000) + 24 * 60 * 60;
	await app.evaluate(
		async ({ session }, payload) => {
			const jar = session.fromPartition(payload.partition);
			await jar.cookies.set({
				url: `${payload.serverUrl}/`,
				name: "pupa_session",
				value: payload.token,
				path: "/",
				httpOnly: true,
				sameSite: "lax",
				expirationDate: payload.expirationDate,
			});
			await jar.cookies.flushStore();
		},
		{ partition, serverUrl, token: sessionToken, expirationDate },
	);
};

const waitForHttpPage = async (
	app: ElectronApplication,
	timeoutMs = WINDOW_TIMEOUT_MS,
): Promise<Page> => {
	const deadline = Date.now() + timeoutMs;
	const first = await app.firstWindow({ timeout: timeoutMs });
	while (Date.now() < deadline) {
		const candidates = [first, ...app.windows()];
		for (const win of candidates) {
			if (win.isClosed()) continue;
			const url = win.url();
			if (url.startsWith("http://") || url.startsWith("https://")) {
				return win;
			}
		}
		await delay(50);
	}
	throw new Error(
		`Timed out waiting for Electron HTTP window (last url=${first.url()}).`,
	);
};

const prepareRemoteColdProfileTemplate = async (options: {
	serverUrl: string;
	sessionToken: string;
}): Promise<string> => {
	const templateDir = mkdtempSync(
		join(tmpdir(), "pupa-bench-desktop-remote-tpl-"),
	);
	writeDataChoice(templateDir, {
		data: "server",
		serverUrl: options.serverUrl,
	});
	const app = await _electron.launch({
		args: [benchDesktopEntry, `--user-data-dir=${templateDir}`],
		cwd: repoRoot,
		colorScheme: null,
		env: buildCleanEnv({ shellEnvProbe: false }),
	});
	try {
		await waitForHttpPage(app, WINDOW_TIMEOUT_MS);
		await injectRemoteSessionCookie(
			app,
			options.serverUrl,
			options.sessionToken,
		);
	} finally {
		await closeElectronApp(app);
	}
	return templateDir;
};

const cloneProfileTemplate = (templateDir: string, prefix: string): string => {
	const targetDir = mkdtempSync(join(tmpdir(), prefix));
	cpSync(templateDir, targetDir, {
		recursive: true,
		filter: (source) => {
			if (source === templateDir) return true;
			return !templateSkipNames.has(basename(source));
		},
	});
	return targetDir;
};

const readAppMetrics = async (
	app: ElectronApplication,
): Promise<ProcessMetricSnapshot[]> => {
	return await app.evaluate(({ app: electronApp }) =>
		electronApp.getAppMetrics().map((metric) => ({
			pid: metric.pid,
			type: metric.type,
			...(metric.name !== undefined
				? { name: metric.name }
				: metric.serviceName !== undefined
					? { name: metric.serviceName }
					: {}),
			workingSetKB: metric.memory.workingSetSize,
			peakWorkingSetKB: metric.memory.peakWorkingSetSize,
			cumulativeCpuSec: metric.cpu.cumulativeCPUUsage ?? 0,
		})),
	);
};

const readRunDomStats = async (page: Page): Promise<RunDomStats> => {
	return await page.evaluate(() => {
		let succeededRuns = 0;
		let failedRuns = 0;
		let cancelledRuns = 0;
		let activeGroups = 0;
		const activeStates = new Set([
			"queued",
			"running",
			"waiting",
			"recovering",
			"resumed",
		]);

		for (const el of document.querySelectorAll("section.run")) {
			const state = el.getAttribute("data-state") ?? "";
			const label =
				el.getAttribute("aria-label") ??
				el.querySelector(".run-title")?.textContent ??
				"";
			if (activeStates.has(state)) {
				activeGroups += 1;
			}
			const doneMatch = /(\d+)\s*完成/.exec(label);
			if (doneMatch?.[1] !== undefined) {
				succeededRuns += Number(doneMatch[1]);
			} else if (state === "succeeded") {
				succeededRuns += 1;
			}
			const failMatch = /(\d+)\s*失败/.exec(label);
			if (failMatch?.[1] !== undefined) {
				failedRuns += Number(failMatch[1]);
			} else if (state === "failed") {
				failedRuns += 1;
			}
			const cancelMatch = /(\d+)\s*已停止/.exec(label);
			if (cancelMatch?.[1] !== undefined) {
				cancelledRuns += Number(cancelMatch[1]);
			} else if (state === "cancelled") {
				cancelledRuns += 1;
			}
		}

		const agentReplies = document.querySelectorAll(
			'article.message[data-author="agent"]',
		).length;
		return {
			succeededRuns,
			failedRuns,
			cancelledRuns,
			activeGroups,
			agentReplies,
		};
	});
};

const nudgeTimelineScroll = async (page: Page, tick: number): Promise<void> => {
	await page
		.evaluate((step) => {
			const el = document.querySelector(".timeline");
			if (!(el instanceof HTMLElement)) return;
			const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
			if (maxTop <= 0) return;
			const offsets = [0, 120, 240, 120, 0] as const;
			const offset = offsets[step % offsets.length] ?? 0;
			el.scrollTop = Math.max(0, maxTop - offset);
		}, tick)
		.catch(() => undefined);
};

const pageFetchJson = async (
	page: Page,
	input: {
		path: string;
		method?: "GET" | "POST";
		body?: unknown;
	},
): Promise<{ status: number; ok: boolean; data: unknown }> => {
	return await page.evaluate(
		async ({ path, method, body, headerName, headerValue }) => {
			const headers: Record<string, string> = {
				[headerName]: headerValue,
			};
			if (body !== undefined) {
				headers["content-type"] = "application/json";
			}
			const response = await fetch(path, {
				method,
				headers,
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			});
			const text = await response.text();
			let data: unknown = null;
			if (text !== "") {
				try {
					data = JSON.parse(text);
				} catch {
					data = text;
				}
			}
			return { status: response.status, ok: response.ok, data };
		},
		{
			path: input.path,
			method: input.method ?? "GET",
			body: input.body,
			headerName: contractHeader,
			headerValue: contractVersion.web,
		},
	);
};

const waitForSignedInSession = async (
	page: Page,
	timeoutMs = WINDOW_TIMEOUT_MS,
): Promise<void> => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const url = page.url();
		if (
			(url.startsWith("http://") || url.startsWith("https://")) &&
			!url.includes("/enter?")
		) {
			try {
				const res = await pageFetchJson(page, { path: paths.session });
				if (res.ok) {
					const parsed = Session.safeParse(res.data);
					if (parsed.success && parsed.data.state === "signed-in") {
						return;
					}
				}
			} catch {}
		}
		await delay(80);
	}
	throw new Error(
		`Timed out waiting for signed-in desktop session (url=${sanitizeText(page.url())}).`,
	);
};

const waitForReadyLocalMachineId = async (
	page: Page,
	timeoutMs = MACHINE_READY_TIMEOUT_MS,
): Promise<string> => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const res = await pageFetchJson(page, { path: paths.machines });
		if (res.ok) {
			const parsed = MachineList.safeParse(res.data);
			if (parsed.success) {
				const ready = parsed.data.machines.find(
					(machine) =>
						machine.online && machine.programs["claude-code"].state === "ready",
				);
				if (ready !== undefined) return ready.id;
			}
		}
		await delay(100);
	}
	throw new Error(
		`Timed out waiting for local desktop machine to come online (${timeoutMs}ms).`,
	);
};

const waitForRoomTimeline = async (
	page: Page,
	minMessages: number,
	timeoutMs = ROOM_READY_TIMEOUT_MS,
): Promise<void> => {
	await page.waitForFunction(
		(expected) => {
			if (document.querySelector(".timeline") === null) return false;
			if (document.querySelectorAll("article.message").length < expected) {
				return false;
			}
			const perf = (
				window as unknown as {
					__pupaPerf?: { snapshot?: () => { marks?: Record<string, number> } };
				}
			).__pupaPerf;
			const marks = perf?.snapshot?.()?.marks;
			return marks === undefined || marks["pupa:room-rendered"] !== undefined;
		},
		minMessages,
		{ timeout: timeoutMs },
	);
	await page.evaluate(
		() =>
			new Promise<void>((resolve) =>
				requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
			),
	);
};

const runColdScenario = async (options: {
	mode: DesktopBenchMode;
	profile: FixtureProfile;
	electronBin: string;
	shellEnvProbe: boolean;
	realMainEntry: boolean;
	remoteTemplateDir?: string;
}): Promise<{
	metrics: Record<string, number>;
	units: Record<string, string>;
	detail: Record<string, unknown>;
}> => {
	const prefix = `desktop.${options.mode}.cold`;
	const perfDir = mkdtempSync(
		join(tmpdir(), `pupa-bench-perf-${options.mode}-`),
	);
	const perfOutPath = join(perfDir, "startup-perf.json");
	let profileDir: string | undefined;

	try {
		if (options.mode === "local") {
			profileDir = mkdtempSync(
				join(tmpdir(), "pupa-bench-desktop-local-cold-"),
			);
			writeDataChoice(profileDir, { data: "this-computer" });
			const dataDir = join(profileDir, "data");
			const workspaceDir = join(profileDir, "workspace");
			mkdirSync(dataDir, { recursive: true });
			mkdirSync(workspaceDir, { recursive: true });
			await seedSqliteFile(join(dataDir, "pupa.sqlite"), {
				profile: options.profile,
				workspaceDir,
			});
		} else {
			if (options.remoteTemplateDir === undefined) {
				throw new Error("Remote cold template profile is missing.");
			}
			profileDir = cloneProfileTemplate(
				options.remoteTemplateDir,
				"pupa-bench-desktop-remote-cold-",
			);
		}

		const entryScript = options.realMainEntry
			? realDesktopEntry
			: benchDesktopEntry;
		const spawnEpochMs = Date.now();
		const env = buildCleanEnv({
			shellEnvProbe: options.shellEnvProbe,
			extra: {
				PUPA_BENCH_SPAWN_MS: String(spawnEpochMs),
				PUPA_PERF_OUT: perfOutPath,
				PUPA_PERF_EXIT_AFTER_INTERACTIVE: "1",
			},
		});

		const child = spawn(
			options.electronBin,
			[entryScript, `--user-data-dir=${profileDir}`],
			{
				cwd: repoRoot,
				env,
				stdio: "ignore",
			},
		);

		const exited = await waitForChildExit(child, COLD_EXIT_TIMEOUT_MS);
		if (exited === null) {
			await terminateChild(child, 3_000);
			throw new Error(
				`Electron ${options.mode} cold startup timed out after ${COLD_EXIT_TIMEOUT_MS}ms.`,
			);
		}
		if (exited.code !== 0) {
			throw new Error(
				`Electron ${options.mode} cold startup exited abnormally (code=${exited.code}, signal=${exited.signal}).`,
			);
		}
		if (!existsSync(perfOutPath)) {
			throw new Error(
				`Electron ${options.mode} cold startup did not write ${perfOutPath}.`,
			);
		}

		const summary = DesktopStartupSummarySchema.parse(
			JSON.parse(readFileSync(perfOutPath, "utf8")),
		) as DesktopStartupSummary;
		if (summary.phasesMs.totalToInteractive === undefined) {
			throw new Error(
				`Electron ${options.mode} cold startup missing renderer_interactive milestone.`,
			);
		}

		const metrics: Record<string, number> = {};
		const units: Record<string, string> = {};
		const phases = summary.phasesMs;
		const rss = summarizeRssByRole(summary.appMetricsAtReady ?? []);

		recordMetrics(metrics, units, prefix, [
			["total_to_interactive_ms", phases.totalToInteractive, "ms"],
			["total_to_ready_to_show_ms", phases.totalToReadyToShow, "ms"],
			["pre_entry_ms", phases.preEntry, "ms"],
			["shell_env_ms", phases.shellEnv, "ms"],
			...(options.mode === "local"
				? ([["start_local_ms", phases.startLocal, "ms"]] as const)
				: []),
			["app_ready_wait_ms", phases.appReadyWait, "ms"],
			["window_create_ms", phases.windowCreate, "ms"],
			["load_to_ready_to_show_ms", phases.loadToReadyToShow, "ms"],
			[
				"ready_to_show_to_interactive_ms",
				phases.readyToShowToInteractive,
				"ms",
			],
			["main_rss_mb", rss.main, "MB"],
			["renderer_rss_mb", rss.renderer, "MB"],
			["gpu_rss_mb", rss.gpu, "MB"],
			["total_rss_mb", rss.total, "MB"],
		]);

		return {
			metrics,
			units,
			detail: sanitizeJsonValue({
				mode: summary.mode,
				shellEnvMode: summary.shellEnvMode,
				processCount: summary.appMetricsAtReady?.length ?? 0,
				webPerfMarks:
					summary.webPerf !== undefined &&
					typeof summary.webPerf.marks === "object" &&
					summary.webPerf.marks !== null
						? Object.keys(summary.webPerf.marks as Record<string, unknown>)
						: [],
			}),
		};
	} finally {
		if (profileDir !== undefined) safeRmDir(profileDir);
		safeRmDir(perfDir);
	}
};

const runSingleStreamPass = async (options: {
	app: ElectronApplication;
	page: Page;
	deliveryId: SeededDataset["primaryDeliveryId"];
	handles: readonly string[];
	profile: FixtureProfile;
	roundLabel: string;
	sampleMetrics: boolean;
}): Promise<{
	streamTotalMs: number;
	beforeAppMetrics: ProcessMetricSnapshot[];
	sampledAppMetrics: ProcessMetricSnapshot[][];
	afterAppMetrics: ProcessMetricSnapshot[];
}> => {
	const beforeStats = await readRunDomStats(options.page);
	const beforeAppMetrics = options.sampleMetrics
		? await readAppMetrics(options.app)
		: [];
	const sampledAppMetrics: ProcessMetricSnapshot[][] = [];

	const mentionPrefix = options.handles.map((handle) => `@${handle}`).join(" ");
	const body = `${mentionPrefix} Benchmark stream ${options.roundLabel} steps=${options.profile.streamingSteps} interval=${options.profile.streamingIntervalMs}`;

	const t0 = performance.now();
	const postRes = await pageFetchJson(options.page, {
		path: paths.messages(options.deliveryId),
		method: "POST",
		body: { body },
	});
	if (!postRes.ok) {
		throw new Error(
			`Failed to trigger stream message (status=${postRes.status}): ${sanitizeText(JSON.stringify(postRes.data))}`,
		);
	}

	const expectedStepsMs =
		options.profile.streamingSteps *
		Math.max(4, options.profile.streamingIntervalMs);
	const streamTimeoutMs = Math.max(
		45_000,
		expectedStepsMs * 6 + options.profile.concurrentAgents * 10_000,
	);
	const deadline = Date.now() + streamTimeoutMs;
	const targetSucceeded = beforeStats.succeededRuns + options.handles.length;
	const targetReplies = beforeStats.agentReplies + options.handles.length;
	let tick = 0;

	while (Date.now() < deadline) {
		const stats = await readRunDomStats(options.page);
		if (stats.failedRuns > beforeStats.failedRuns) {
			throw new Error(
				`Streaming run failed during ${options.roundLabel} (failed=${stats.failedRuns - beforeStats.failedRuns}).`,
			);
		}
		if (stats.cancelledRuns > beforeStats.cancelledRuns) {
			throw new Error(
				`Streaming run cancelled during ${options.roundLabel} (cancelled=${stats.cancelledRuns - beforeStats.cancelledRuns}).`,
			);
		}
		if (
			stats.succeededRuns >= targetSucceeded &&
			stats.agentReplies >= targetReplies &&
			stats.activeGroups === 0
		) {
			const streamTotalMs = performance.now() - t0;
			const afterAppMetrics = options.sampleMetrics
				? await readAppMetrics(options.app)
				: [];
			return {
				streamTotalMs,
				beforeAppMetrics,
				sampledAppMetrics,
				afterAppMetrics,
			};
		}

		await nudgeTimelineScroll(options.page, tick);
		tick += 1;
		if (options.sampleMetrics) {
			sampledAppMetrics.push(await readAppMetrics(options.app));
		}
		await delay(APP_METRICS_SAMPLE_MS);
	}

	const finalStats = await readRunDomStats(options.page);
	throw new Error(
		`Timed out waiting for ${options.handles.length} streaming runs (${streamTimeoutMs}ms). succeeded=${finalStats.succeededRuns}/${targetSucceeded} replies=${finalStats.agentReplies}/${targetReplies} activeGroups=${finalStats.activeGroups}`,
	);
};

const runStreamScenario = async (options: {
	mode: DesktopBenchMode;
	profile: FixtureProfile;
	webRoot: string;
	round: number;
	captureArtifacts: boolean;
	artifactsDir?: string;
	trace: boolean;
	pftrace: boolean;
	profileCpu: boolean;
	onPostgresStarted: () => void;
}): Promise<{
	metrics: Record<string, number>;
	units: Record<string, string>;
	prodBuildVerified: boolean;
	artifacts: Array<{ kind: string; scenario: string; path: string }>;
	detail: Record<string, unknown>;
}> => {
	const prefix = `desktop.${options.mode}.stream`;
	const artifacts: Array<{ kind: string; scenario: string; path: string }> = [];
	const profileDir = mkdtempSync(
		join(tmpdir(), `pupa-bench-desktop-${options.mode}-stream-`),
	);
	const workspaceDir = join(profileDir, "workspace");
	mkdirSync(workspaceDir, { recursive: true });

	let remoteServer: RemoteServerHandle | undefined;
	let app: ElectronApplication | undefined;
	let cdp: CDPSession | undefined;

	try {
		let dataset: SeededDataset;
		let serverUrl: string | undefined;

		if (options.mode === "local") {
			writeDataChoice(profileDir, { data: "this-computer" });
			const dataDir = join(profileDir, "data");
			mkdirSync(dataDir, { recursive: true });
			dataset = await seedSqliteFile(join(dataDir, "pupa.sqlite"), {
				profile: options.profile,
				workspaceDir,
			});
		} else {
			options.onPostgresStarted();
			const dbUrl = await createTestDatabase();
			dataset = await seedPostgresDatabase(dbUrl, {
				profile: options.profile,
				workspaceDir,
			});
			remoteServer = await startRemoteBenchServer({
				databaseUrl: dbUrl,
				webRoot: options.webRoot,
				profile: options.profile,
			});
			serverUrl = remoteServer.url;
			writeDataChoice(profileDir, { data: "server", serverUrl });
		}

		const env = buildCleanEnv({
			shellEnvProbe: false,
			extra: {
				PUPA_BENCH_STEPS: String(options.profile.streamingSteps),
				PUPA_BENCH_INTERVAL_MS: String(options.profile.streamingIntervalMs),
			},
		});

		app = await _electron.launch({
			args: [benchDesktopEntry, `--user-data-dir=${profileDir}`],
			cwd: repoRoot,
			colorScheme: null,
			env,
		});

		const page = await waitForHttpPage(app, WINDOW_TIMEOUT_MS);
		await page.waitForLoadState("domcontentloaded");

		// Prevent macOS occlusion/background throttling on hidden BrowserWindow
		// so rAF ticks at display refresh rate and GPU compositing stays active.
		await app.evaluate(({ BrowserWindow }) => {
			for (const win of BrowserWindow.getAllWindows()) {
				if (win.isDestroyed() || win.isModal()) continue;
				win.webContents.setBackgroundThrottling(false);
				if (!win.isVisible()) win.showInactive();
			}
		});

		let activeHandles: string[];
		let targetOrigin: string;

		if (options.mode === "local") {
			await waitForSignedInSession(page, WINDOW_TIMEOUT_MS);
			targetOrigin = new URL(page.url()).origin;
			const machineId = await waitForReadyLocalMachineId(
				page,
				MACHINE_READY_TIMEOUT_MS,
			);
			activeHandles = [];
			for (let idx = 0; idx < options.profile.concurrentAgents; idx += 1) {
				const handle = `benchlive${idx + 1}`;
				const addRes = await pageFetchJson(page, {
					path: paths.agents(dataset.primaryDeliveryId),
					method: "POST",
					body: {
						handle,
						displayName: `Bench Live ${idx + 1}`,
						runner: "claude-code",
						model: "claude-sonnet-5-5",
						host: {
							kind: "machine",
							machineId,
							acceptsRoomCommands: true,
						},
					},
				});
				if (!addRes.ok) {
					throw new Error(
						`Failed to add live local bench agent ${handle} (status=${addRes.status}): ${sanitizeText(JSON.stringify(addRes.data))}`,
					);
				}
				activeHandles.push(handle);
			}
		} else {
			if (serverUrl === undefined) {
				throw new Error("Remote server URL missing during stream prep.");
			}
			targetOrigin = serverUrl;
			await injectRemoteSessionCookie(app, serverUrl, dataset.sessionToken);
			activeHandles = [...dataset.agentHandles];
		}

		await page.goto(`${targetOrigin}/d/${dataset.primaryDeliveryId}`, {
			waitUntil: "domcontentloaded",
		});

		const prodCheck = await verifyProdBuildOnPage(page);
		if (!prodCheck.ok) {
			throw new Error(
				`Production build verification failed (${options.mode}): ${prodCheck.reason ?? "unknown reason"}`,
			);
		}

		await waitForRoomTimeline(
			page,
			options.profile.messagesPerRoom,
			ROOM_READY_TIMEOUT_MS,
		);

		cdp = await page.context().newCDPSession(page);
		await cdp.send("Performance.enable");
		await resetWebPerfPhases(page);
		const beforeCdp = await readCdpPerfCounters(cdp);
		await startJankMonitors(page);

		const shouldTraceCdp =
			options.captureArtifacts &&
			options.trace &&
			options.artifactsDir !== undefined;
		const shouldPftrace =
			options.captureArtifacts &&
			options.pftrace &&
			options.artifactsDir !== undefined;
		const shouldCpuProfile =
			options.captureArtifacts &&
			options.profileCpu &&
			options.artifactsDir !== undefined;

		let cdpTracer: Awaited<ReturnType<typeof startCdpTrace>> | undefined;
		let pftraceRunningInline = false;
		let cpuProfiler: Awaited<ReturnType<typeof startCdpCpuProfile>> | undefined;

		if (shouldTraceCdp) {
			cdpTracer = await startCdpTrace(cdp);
		} else if (shouldPftrace) {
			await app.evaluate(
				async ({ contentTracing }, categories) => {
					await contentTracing.startRecording({
						included_categories: categories,
					});
				},
				[...DEFAULT_TRACE_CATEGORIES],
			);
			pftraceRunningInline = true;
		}
		if (shouldCpuProfile) {
			cpuProfiler = await startCdpCpuProfile(cdp);
		}

		let streamPass: Awaited<ReturnType<typeof runSingleStreamPass>>;
		let jank: Awaited<ReturnType<typeof stopJankMonitors>>;
		let afterCdp: Awaited<ReturnType<typeof readCdpPerfCounters>>;
		let webPerf: Awaited<ReturnType<typeof readWebPerfSnapshot>>;
		let traceSummary: TraceSummary | undefined;
		let cpuProfileSummary: unknown;

		try {
			streamPass = await runSingleStreamPass({
				app,
				page,
				deliveryId: dataset.primaryDeliveryId,
				handles: activeHandles,
				profile: options.profile,
				roundLabel: `${options.mode}-r${options.round}`,
				sampleMetrics: true,
			});
			jank = await stopJankMonitors(page);
			afterCdp = await readCdpPerfCounters(cdp);
			webPerf = await readWebPerfSnapshot(page);
		} finally {
			if (cdpTracer !== undefined && options.artifactsDir !== undefined) {
				const tracePath = join(
					options.artifactsDir,
					`desktop-${options.mode}-stream.trace.json`,
				);
				try {
					traceSummary = await cdpTracer.stop(tracePath);
					artifacts.push({
						kind: "trace",
						scenario: prefix,
						path: tracePath,
					});
				} catch {}
			}
			if (pftraceRunningInline && options.artifactsDir !== undefined) {
				const pftracePath = join(
					options.artifactsDir,
					`desktop-${options.mode}-stream.pftrace`,
				);
				mkdirSync(options.artifactsDir, { recursive: true });
				try {
					await app.evaluate(async ({ contentTracing }, outPath) => {
						await contentTracing.stopRecording(outPath);
					}, pftracePath);
					artifacts.push({
						kind: "pftrace",
						scenario: prefix,
						path: pftracePath,
					});
				} catch {}
			}
			if (cpuProfiler !== undefined && options.artifactsDir !== undefined) {
				const profilePath = join(
					options.artifactsDir,
					`desktop-${options.mode}-stream.cpuprofile`,
				);
				try {
					cpuProfileSummary = await cpuProfiler.stop(profilePath);
					artifacts.push({
						kind: "cpuprofile",
						scenario: prefix,
						path: profilePath,
					});
				} catch {}
			}
		}

		// Chromium allows only one active trace session at a time. When both
		// CDP JSON trace and Electron .pftrace are requested, capture .pftrace
		// cleanly in an isolated follow-up pass after measured metrics finish.
		if (
			shouldPftrace &&
			!pftraceRunningInline &&
			options.artifactsDir !== undefined
		) {
			const pftracePath = join(
				options.artifactsDir,
				`desktop-${options.mode}-stream.pftrace`,
			);
			mkdirSync(options.artifactsDir, { recursive: true });
			await app.evaluate(
				async ({ contentTracing }, categories) => {
					await contentTracing.startRecording({
						included_categories: categories,
					});
				},
				[...DEFAULT_TRACE_CATEGORIES],
			);
			try {
				await runSingleStreamPass({
					app,
					page,
					deliveryId: dataset.primaryDeliveryId,
					handles: activeHandles,
					profile: options.profile,
					roundLabel: `${options.mode}-r${options.round}-pftrace`,
					sampleMetrics: false,
				});
			} finally {
				await app.evaluate(async ({ contentTracing }, outPath) => {
					await contentTracing.stopRecording(outPath);
				}, pftracePath);
				artifacts.push({
					kind: "pftrace",
					scenario: prefix,
					path: pftracePath,
				});
			}
		}

		const procStats = computeStreamProcessStats(
			streamPass.beforeAppMetrics,
			streamPass.sampledAppMetrics,
			streamPass.afterAppMetrics,
			streamPass.streamTotalMs,
		);

		const metrics: Record<string, number> = {};
		const units: Record<string, string> = {};
		const phases = webPerf?.phases;

		recordMetrics(metrics, units, prefix, [
			["stream_total_ms", streamPass.streamTotalMs, "ms"],
			["main_cpu_pct", procStats.cpuPct.main, "%"],
			["renderer_cpu_pct", procStats.cpuPct.renderer, "%"],
			["gpu_cpu_pct", procStats.cpuPct.gpu, "%"],
			["total_cpu_pct", procStats.cpuPct.total, "%"],
			["main_rss_mb", procStats.peakRssMb.main, "MB"],
			["renderer_rss_mb", procStats.peakRssMb.renderer, "MB"],
			["gpu_rss_mb", procStats.peakRssMb.gpu, "MB"],
			["total_rss_mb", procStats.peakRssMb.total, "MB"],
			["raf_p50_ms", jank.rafP50Ms, "ms"],
			["raf_p95_ms", jank.rafP95Ms, "ms"],
			["raf_max_ms", jank.rafMaxMs, "ms"],
			["raf_dropped_16ms_count", jank.rafDropped16Count, "count"],
			["loaf_count", jank.loafCount, "count"],
			["loaf_blocking_ms", jank.loafBlockingMs, "ms"],
			[
				"phase_read_feed_frame_total_ms",
				phases?.readFeedFrame?.totalMs ?? 0,
				"ms",
			],
			["phase_reduce_room_total_ms", phases?.reduceRoom?.totalMs ?? 0, "ms"],
			["phase_feed_flush_total_ms", phases?.feedFlush?.totalMs ?? 0, "ms"],
			["phase_react_commit_total_ms", phases?.reactCommit?.totalMs ?? 0, "ms"],
			[
				"phase_timeline_layout_total_ms",
				phases?.timelineLayout?.totalMs ?? 0,
				"ms",
			],
			["renderer_js_heap_mb", afterCdp.jsHeapMB, "MB"],
			[
				"cdp_layout_count",
				Math.max(0, afterCdp.layoutCount - beforeCdp.layoutCount),
				"count",
			],
			[
				"cdp_layout_ms",
				Math.max(0, afterCdp.layoutMs - beforeCdp.layoutMs),
				"ms",
			],
			...(traceSummary === undefined
				? []
				: ([
						[
							"trace_forced_reflow_count",
							traceSummary.forcedReflowCount,
							"count",
						],
						["trace_process_count", traceSummary.processNames.length, "count"],
					] as const)),
		]);

		return {
			metrics,
			units,
			prodBuildVerified: true,
			artifacts,
			detail: sanitizeJsonValue({
				rafFrames: jank.rafFrames,
				loafSupported: jank.loafSupported,
				appMetricsSamples: streamPass.sampledAppMetrics.length,
				...(traceSummary === undefined
					? {}
					: { traceProcessNames: traceSummary.processNames }),
				...(cpuProfileSummary === undefined ? {} : { cpuProfileSummary }),
			}),
		};
	} finally {
		if (cdp !== undefined) {
			await cdp.detach().catch(() => undefined);
		}
		if (app !== undefined) {
			await closeElectronApp(app);
		}
		if (remoteServer !== undefined) {
			await remoteServer.stop();
		}
		safeRmDir(profileDir);
	}
};

export const runDesktopBench = async (
	options: DesktopBenchOptions,
): Promise<DesktopBenchResult> => {
	if (process.platform !== "darwin") {
		throw new Error(
			`Desktop benchmark requires macOS (darwin); current platform is ${process.platform}.`,
		);
	}
	if (!Number.isInteger(options.rounds) || options.rounds < 1) {
		throw new Error(
			`Invalid rounds: ${options.rounds} (expected integer >= 1).`,
		);
	}

	const profile = FixtureProfile.parse(options.profile);
	const modes: readonly DesktopBenchMode[] = options.modes ?? [
		"local",
		"remote",
	];
	const scenarios: readonly DesktopBenchScenario[] = options.scenarios ?? [
		"cold",
		"stream",
	];
	const webRoot = options.webRoot ?? join(repoRoot, "dist/web");
	if (!hasBuiltWebAssets(webRoot)) {
		throw new Error(
			`Missing production web build at ${join(webRoot, "index.html")}. Run "pnpm build" first.`,
		);
	}

	const electronBin = resolveElectronBinary();
	const shellEnvProbe = options.shellEnvProbe === true;
	const realMainEntry = options.realMainEntry === true;
	const managePostgres = options.managePostgres !== false;
	const trace = options.trace === true;
	const pftrace = options.pftrace === true;
	const profileCpu = options.profileCpu === true;

	const progress = (line: string) => {
		options.onProgress?.(sanitizeText(line));
	};

	let startedPostgres = false;
	let remoteColdServer: RemoteServerHandle | undefined;
	let remoteColdTemplateDir: string | undefined;
	let remoteColdWorkspaceDir: string | undefined;

	const measuredRounds: ScenarioRoundResult[] = [];
	const allArtifacts: Array<{ kind: string; scenario: string; path: string }> =
		[];
	const allErrors: string[] = [];
	let sawStreamProdCheck = false;
	let prodBuildVerified = true;

	try {
		if (modes.includes("remote") && scenarios.includes("cold")) {
			progress(
				"desktop.remote.cold: preparing remote server and cookie template",
			);
			startedPostgres = true;
			const coldDbUrl = await createTestDatabase();
			remoteColdWorkspaceDir = mkdtempSync(
				join(tmpdir(), "pupa-bench-desktop-remote-cold-ws-"),
			);
			const coldDataset = await seedPostgresDatabase(coldDbUrl, {
				profile,
				workspaceDir: remoteColdWorkspaceDir,
			});
			remoteColdServer = await startRemoteBenchServer({
				databaseUrl: coldDbUrl,
				webRoot,
				profile,
			});
			remoteColdTemplateDir = await prepareRemoteColdProfileTemplate({
				serverUrl: remoteColdServer.url,
				sessionToken: coldDataset.sessionToken,
			});
		}

		for (let round = 0; round <= options.rounds; round += 1) {
			const isWarmup = round === 0;
			const roundLabel = isWarmup
				? "warmup"
				: `round ${round}/${options.rounds}`;
			const roundMetrics: Record<string, number> = {};
			const roundUnits: Record<string, string> = {};
			const roundErrors: string[] = [];
			const roundArtifacts: Array<{
				kind: string;
				scenario: string;
				path: string;
			}> = [];
			const roundDetail: Record<string, unknown> = {};
			let roundProdOk = true;

			for (const mode of modes) {
				if (scenarios.includes("cold")) {
					progress(`desktop.${mode}.cold (${roundLabel})`);
					try {
						const cold = await runColdScenario({
							mode,
							profile,
							electronBin,
							shellEnvProbe,
							realMainEntry,
							remoteTemplateDir:
								mode === "remote" ? remoteColdTemplateDir : undefined,
						});
						if (!isWarmup) {
							Object.assign(roundMetrics, cold.metrics);
							Object.assign(roundUnits, cold.units);
							roundDetail[`desktop.${mode}.cold`] = cold.detail;
						}
					} catch (error) {
						const msg = `desktop.${mode}.cold (${roundLabel}): ${formatError(error)}`;
						progress(`error: ${msg}`);
						if (!isWarmup) {
							roundErrors.push(msg);
							allErrors.push(msg);
						}
					}
				}

				if (scenarios.includes("stream")) {
					progress(`desktop.${mode}.stream (${roundLabel})`);
					try {
						const stream = await runStreamScenario({
							mode,
							profile,
							webRoot,
							round,
							captureArtifacts: round === 1,
							artifactsDir: options.artifactsDir,
							trace,
							pftrace,
							profileCpu,
							onPostgresStarted: () => {
								startedPostgres = true;
							},
						});
						sawStreamProdCheck = true;
						if (!stream.prodBuildVerified) {
							prodBuildVerified = false;
							roundProdOk = false;
						}
						if (!isWarmup) {
							Object.assign(roundMetrics, stream.metrics);
							Object.assign(roundUnits, stream.units);
							roundArtifacts.push(...stream.artifacts);
							allArtifacts.push(...stream.artifacts);
							roundDetail[`desktop.${mode}.stream`] = stream.detail;
						}
					} catch (error) {
						const msg = `desktop.${mode}.stream (${roundLabel}): ${formatError(error)}`;
						progress(`error: ${msg}`);
						if (msg.includes("Production build verification failed")) {
							sawStreamProdCheck = true;
							prodBuildVerified = false;
							roundProdOk = false;
						}
						if (!isWarmup) {
							roundErrors.push(msg);
							allErrors.push(msg);
						}
					}
				}
			}

			if (!isWarmup) {
				measuredRounds.push({
					round,
					metrics: roundMetrics,
					units: roundUnits,
					errors: roundErrors,
					prodBuildVerified: sawStreamProdCheck ? roundProdOk : true,
					...(roundArtifacts.length > 0 ? { artifacts: roundArtifacts } : {}),
					...(Object.keys(roundDetail).length > 0
						? { detail: roundDetail }
						: {}),
				});
			}
		}
	} finally {
		if (remoteColdServer !== undefined) {
			await remoteColdServer.stop();
		}
		if (remoteColdTemplateDir !== undefined) {
			safeRmDir(remoteColdTemplateDir);
		}
		if (remoteColdWorkspaceDir !== undefined) {
			safeRmDir(remoteColdWorkspaceDir);
		}
		if (startedPostgres && managePostgres) {
			await stopTestPostgres();
		}
	}

	return {
		rounds: measuredRounds,
		prodBuildVerified: sawStreamProdCheck
			? prodBuildVerified
			: hasBuiltWebAssets(webRoot),
		artifacts: allArtifacts,
		errors: allErrors,
	};
};
