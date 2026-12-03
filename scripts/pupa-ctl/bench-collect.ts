import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { gzipSync } from "node:zlib";
import type { CDPSession, Page } from "@playwright/test";
import type { BundleFileSummary, BundleSummary } from "./bench-report.ts";
import { CpuProfile, summarizeProfile } from "./profile.ts";
import { sanitizeJsonValue, sanitizeText } from "./sanitize.ts";

export type ScenarioRoundResult = {
	round: number;
	metrics: Record<string, number>;
	units: Record<string, string>;
	errors: string[];
	prodBuildVerified?: boolean;
	artifacts?: Array<{ kind: string; scenario: string; path: string }>;
	detail?: Record<string, unknown>;
};

export type ParsedServerTiming = Record<
	string,
	{ durMs: number; desc?: string }
>;

export const parseServerTiming = (
	header: string | null | undefined,
): ParsedServerTiming => {
	const result: ParsedServerTiming = {};
	if (header === null || header === undefined || header.trim() === "") {
		return result;
	}
	for (const part of header.split(",")) {
		const segments = part
			.split(";")
			.map((segment) => segment.trim())
			.filter(Boolean);
		const name = segments[0];
		if (name === undefined) continue;
		let durMs = 0;
		let desc: string | undefined;
		for (const segment of segments.slice(1)) {
			const eq = segment.indexOf("=");
			if (eq === -1) continue;
			const key = segment.slice(0, eq).trim().toLowerCase();
			const rawValue = segment.slice(eq + 1).trim();
			if (key === "dur") {
				const parsed = Number(rawValue);
				if (Number.isFinite(parsed)) durMs = parsed;
			} else if (key === "desc") {
				desc = rawValue.replace(/^"(.*)"$/, "$1");
			}
		}
		result[name] = desc === undefined ? { durMs } : { durMs, desc };
	}
	return result;
};

export const measureWebBundle = (webRoot: string): BundleSummary => {
	const indexHtml = join(webRoot, "index.html");
	if (!existsSync(indexHtml)) {
		throw new Error(
			`Missing production web build at ${indexHtml}. Run "pnpm build" first.`,
		);
	}
	const files: BundleFileSummary[] = [];
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir).sort()) {
			const full = join(dir, entry);
			const stat = statSync(full);
			if (stat.isDirectory()) {
				walk(full);
				continue;
			}
			const raw = readFileSync(full);
			files.push({
				path: relative(webRoot, full),
				bytes: raw.length,
				gzipBytes: gzipSync(raw).length,
			});
		}
	};
	walk(webRoot);
	let jsBytes = 0;
	let jsGzipBytes = 0;
	let cssBytes = 0;
	let cssGzipBytes = 0;
	for (const file of files) {
		if (file.path.endsWith(".js")) {
			jsBytes += file.bytes;
			jsGzipBytes += file.gzipBytes;
		} else if (file.path.endsWith(".css")) {
			cssBytes += file.bytes;
			cssGzipBytes += file.gzipBytes;
		}
	}
	return { webRoot, jsBytes, jsGzipBytes, cssBytes, cssGzipBytes, files };
};

export type ProdBuildCheck = {
	ok: boolean;
	scripts: string[];
	reason?: string;
};

export const verifyProdBuildOnPage = async (
	page: Page,
): Promise<ProdBuildCheck> => {
	const scripts = await page.evaluate(() =>
		[...document.scripts]
			.map((script) => script.getAttribute("src") ?? script.src ?? "")
			.filter((src) => src !== ""),
	);
	const viteDev = scripts.some(
		(src) =>
			src.includes("/@vite/") ||
			src.includes("/@react-refresh") ||
			src.endsWith(".tsx") ||
			src.endsWith(".ts"),
	);
	const hasBuiltAsset = scripts.some(
		(src) => src.includes("/assets/") && src.endsWith(".js"),
	);
	if (viteDev) {
		return {
			ok: false,
			scripts,
			reason: `Vite dev script detected on page: ${scripts.join(", ")}`,
		};
	}
	if (!hasBuiltAsset) {
		return {
			ok: false,
			scripts,
			reason: `No built /assets/*.js bundle detected on page: ${scripts.join(", ")}`,
		};
	}
	return { ok: true, scripts };
};

export type WebPerfSnapshot = {
	bootMs: number;
	marks: Record<string, number>;
	measures: Record<string, number>;
	phases: Record<
		string,
		{
			count: number;
			totalMs: number;
			maxMs: number;
			p50Ms: number;
			p95Ms: number;
		}
	>;
};

export const readWebPerfSnapshot = async (
	page: Page,
): Promise<WebPerfSnapshot | null> => {
	return await page.evaluate(() => {
		const perf = (
			window as unknown as {
				__pupaPerf?: { snapshot?: () => WebPerfSnapshot };
			}
		).__pupaPerf;
		return typeof perf?.snapshot === "function" ? perf.snapshot() : null;
	});
};

export const resetWebPerfPhases = async (page: Page): Promise<void> => {
	await page.evaluate(() => {
		const perf = (
			window as unknown as {
				__pupaPerf?: { reset?: () => void };
			}
		).__pupaPerf;
		perf?.reset?.();
	});
};

export type JankSummary = {
	rafFrames: number;
	rafP50Ms: number;
	rafP95Ms: number;
	rafP99Ms: number;
	rafMaxMs: number;
	rafDropped16Count: number;
	rafDropped33Count: number;
	rafDropped50Count: number;
	loafSupported: boolean;
	loafCount: number;
	loafMaxMs: number;
	loafBlockingMs: number;
	loafScriptMs: number;
	loafStyleLayoutMs: number;
};

export const startJankMonitors = async (page: Page): Promise<void> => {
	await page.evaluate(() => {
		const w = window as unknown as Record<string, unknown>;
		const loafEntries: Array<{
			duration: number;
			blockingDuration: number;
			scriptMs: number;
			styleLayoutMs: number;
		}> = [];
		const supported =
			typeof PerformanceObserver !== "undefined" &&
			(PerformanceObserver.supportedEntryTypes?.includes(
				"long-animation-frame",
			) ??
				false);
		w.__benchLoafSupported = supported;
		w.__benchLoaf = loafEntries;
		if (supported) {
			const obs = new PerformanceObserver((list) => {
				for (const raw of list.getEntries()) {
					const entry = raw as unknown as {
						startTime?: number;
						duration?: number;
						blockingDuration?: number;
						styleAndLayoutStart?: number;
						scripts?: Array<{ duration?: number }>;
					};
					const start = entry.startTime ?? 0;
					const duration = entry.duration ?? 0;
					const blockingDuration = entry.blockingDuration ?? 0;
					const styleStart = entry.styleAndLayoutStart ?? 0;
					const styleLayoutMs =
						styleStart > 0 ? Math.max(0, start + duration - styleStart) : 0;
					const scriptMs = Array.isArray(entry.scripts)
						? entry.scripts.reduce((acc, s) => acc + (s.duration ?? 0), 0)
						: 0;
					loafEntries.push({
						duration,
						blockingDuration,
						scriptMs,
						styleLayoutMs,
					});
				}
			});
			obs.observe({ type: "long-animation-frame", buffered: false });
			w.__benchLoafObs = obs;
		}
		const deltas: number[] = [];
		w.__benchRafDeltas = deltas;
		w.__benchRafStop = false;
		let prev = performance.now();
		const tick = (now: number) => {
			deltas.push(Math.max(0, now - prev));
			prev = now;
			if (!w.__benchRafStop) requestAnimationFrame(tick);
		};
		requestAnimationFrame(tick);
	});
};

export const stopJankMonitors = async (page: Page): Promise<JankSummary> => {
	return await page.evaluate(() => {
		const w = window as unknown as Record<string, unknown>;
		w.__benchRafStop = true;
		(w.__benchLoafObs as PerformanceObserver | undefined)?.disconnect();
		const rawDeltas = (w.__benchRafDeltas as number[] | undefined) ?? [];
		const sorted = [...rawDeltas].sort((a, b) => a - b);
		const q = (p: number) => {
			if (sorted.length === 0) return 0;
			const idx = Math.min(
				sorted.length - 1,
				Math.max(0, Math.ceil(p * sorted.length) - 1),
			);
			return sorted[idx] ?? 0;
		};
		const loafs =
			(w.__benchLoaf as
				| Array<{
						duration: number;
						blockingDuration: number;
						scriptMs: number;
						styleLayoutMs: number;
				  }>
				| undefined) ?? [];
		return {
			rafFrames: sorted.length,
			rafP50Ms: q(0.5),
			rafP95Ms: q(0.95),
			rafP99Ms: q(0.99),
			rafMaxMs: sorted.length > 0 ? (sorted[sorted.length - 1] ?? 0) : 0,
			rafDropped16Count: sorted.filter((d) => d > 20).length,
			rafDropped33Count: sorted.filter((d) => d > 33.3).length,
			rafDropped50Count: sorted.filter((d) => d > 50).length,
			loafSupported: Boolean(w.__benchLoafSupported),
			loafCount: loafs.length,
			loafMaxMs: loafs.reduce((acc, e) => Math.max(acc, e.duration), 0),
			loafBlockingMs: loafs.reduce((acc, e) => acc + e.blockingDuration, 0),
			loafScriptMs: loafs.reduce((acc, e) => acc + e.scriptMs, 0),
			loafStyleLayoutMs: loafs.reduce((acc, e) => acc + e.styleLayoutMs, 0),
		};
	});
};

export type CdpPerfCounters = {
	layoutCount: number;
	layoutMs: number;
	recalcStyleCount: number;
	recalcStyleMs: number;
	scriptMs: number;
	taskMs: number;
	jsHeapMB: number;
	nodes: number;
};

export const readCdpPerfCounters = async (
	cdp: CDPSession,
): Promise<CdpPerfCounters> => {
	const response = (await cdp.send("Performance.getMetrics")) as {
		metrics: Array<{ name: string; value: number }>;
	};
	const byName = new Map(response.metrics.map((m) => [m.name, m.value]));
	return {
		layoutCount: byName.get("LayoutCount") ?? 0,
		layoutMs: (byName.get("LayoutDuration") ?? 0) * 1000,
		recalcStyleCount: byName.get("RecalcStyleCount") ?? 0,
		recalcStyleMs: (byName.get("RecalcStyleDuration") ?? 0) * 1000,
		scriptMs: (byName.get("ScriptDuration") ?? 0) * 1000,
		taskMs: (byName.get("TaskDuration") ?? 0) * 1000,
		jsHeapMB: (byName.get("JSHeapUsedSize") ?? 0) / (1024 * 1024),
		nodes: byName.get("Nodes") ?? 0,
	};
};

export type TraceEvent = {
	pid?: number;
	tid?: number;
	ts?: number;
	dur?: number;
	ph?: string;
	cat?: string;
	name?: string;
	args?: Record<string, unknown>;
};

export type TraceSummary = {
	eventCount: number;
	processNames: string[];
	userTimingCount: number;
	layoutCount: number;
	layoutMs: number;
	forcedReflowCount: number;
	recalcStyleCount: number;
	recalcStyleMs: number;
	rafFireCount: number;
	rafFireMs: number;
};

export const analyzeChromeTraceEvents = (
	events: readonly TraceEvent[],
): TraceSummary => {
	const processNames = new Map<number, string>();
	const jsFrameWindows: Array<{
		pid: number;
		tid: number;
		start: number;
		end: number;
	}> = [];
	const layouts: Array<{
		pid: number;
		tid: number;
		start: number;
		end: number;
		durMs: number;
		hasStack: boolean;
	}> = [];
	let userTimingCount = 0;
	let recalcStyleCount = 0;
	let recalcStyleMs = 0;
	let rafFireCount = 0;
	let rafFireMs = 0;

	for (const event of events) {
		if (
			event.ph === "M" &&
			event.name === "process_name" &&
			event.pid !== undefined &&
			typeof event.args?.name === "string"
		) {
			processNames.set(event.pid, event.args.name);
		}
		if (event.cat?.includes("blink.user_timing")) {
			userTimingCount += 1;
		}
		const ts = event.ts ?? 0;
		const dur = event.dur ?? 0;
		const durMs = dur / 1000;
		if (
			event.name === "FireAnimationFrame" ||
			event.name === "FunctionCall" ||
			event.name === "EvaluateScript"
		) {
			if (event.name === "FireAnimationFrame") {
				rafFireCount += 1;
				rafFireMs += durMs;
			}
			if (event.pid !== undefined && event.tid !== undefined && dur > 0) {
				jsFrameWindows.push({
					pid: event.pid,
					tid: event.tid,
					start: ts,
					end: ts + dur,
				});
			}
		} else if (event.name === "Layout") {
			const beginData = event.args?.beginData as
				| Record<string, unknown>
				| undefined;
			const hasStack =
				beginData !== undefined &&
				beginData !== null &&
				"stackTrace" in beginData;
			layouts.push({
				pid: event.pid ?? -1,
				tid: event.tid ?? -1,
				start: ts,
				end: ts + dur,
				durMs,
				hasStack,
			});
		} else if (
			event.name === "UpdateLayoutTree" ||
			event.name === "RecalculateStyles"
		) {
			recalcStyleCount += 1;
			recalcStyleMs += durMs;
		}
	}

	let forcedReflowCount = 0;
	let layoutMs = 0;
	for (const layout of layouts) {
		layoutMs += layout.durMs;
		if (
			layout.hasStack ||
			jsFrameWindows.some(
				(win) =>
					win.pid === layout.pid &&
					win.tid === layout.tid &&
					layout.start >= win.start &&
					layout.end <= win.end,
			)
		) {
			forcedReflowCount += 1;
		}
	}

	return {
		eventCount: events.length,
		processNames: [...new Set(processNames.values())].sort(),
		userTimingCount,
		layoutCount: layouts.length,
		layoutMs,
		forcedReflowCount,
		recalcStyleCount,
		recalcStyleMs,
		rafFireCount,
		rafFireMs,
	};
};

export const DEFAULT_TRACE_CATEGORIES = [
	"devtools.timeline",
	"disabled-by-default-devtools.timeline",
	"disabled-by-default-devtools.timeline.frame",
	"blink.user_timing",
	"v8.execute",
	"electron",
	"browser",
	"toplevel",
	"gpu",
] as const;

export const startCdpTrace = async (
	cdp: CDPSession,
	categories: readonly string[] = DEFAULT_TRACE_CATEGORIES,
) => {
	const events: TraceEvent[] = [];
	const onData = (payload: { value: TraceEvent[] }) => {
		events.push(...payload.value);
	};
	cdp.on("Tracing.dataCollected", onData);
	const completed = new Promise<void>((resolve) => {
		cdp.once("Tracing.tracingComplete", () => resolve());
	});
	await cdp.send("Tracing.start", {
		traceConfig: { includedCategories: [...categories] },
		transferMode: "ReportEvents",
	});
	return {
		stop: async (savePath?: string): Promise<TraceSummary> => {
			await cdp.send("Tracing.end");
			await completed;
			cdp.off("Tracing.dataCollected", onData);
			const summary = analyzeChromeTraceEvents(events);
			if (savePath !== undefined) {
				mkdirSync(join(savePath, ".."), { recursive: true });
				const sanitized = sanitizeJsonValue({ traceEvents: events });
				writeFileSync(savePath, JSON.stringify(sanitized), "utf8");
			}
			return summary;
		},
	};
};

export const startCdpCpuProfile = async (cdp: CDPSession) => {
	await cdp.send("Profiler.enable");
	await cdp.send("Profiler.setSamplingInterval", { interval: 200 });
	await cdp.send("Profiler.start");
	return {
		stop: async (savePath: string) => {
			const raw = (await cdp.send("Profiler.stop")) as { profile: unknown };
			await cdp.send("Profiler.disable").catch(() => undefined);
			mkdirSync(join(savePath, ".."), { recursive: true });
			const sanitized = sanitizeJsonValue(raw.profile);
			writeFileSync(savePath, sanitizeText(JSON.stringify(sanitized)), "utf8");
			const parsed = CpuProfile.safeParse(sanitized);
			return parsed.success ? summarizeProfile(parsed.data, 12) : null;
		},
	};
};

export type ProcessEntry = {
	pid: number;
	command: string;
};

const trackedProcessPattern =
	/(?:pupa-postgres-|bench-server-entry\.ts|bench-desktop-entry\.ts|pupa-bench-|src\/desktop\/main\.ts|chrome-headless-shell|--remote-debugging-pipe)/;

export const snapshotTrackedProcesses = (): Map<number, string> => {
	const result = spawnSync("ps", ["-axo", "pid=,command="], {
		encoding: "utf8",
	});
	const map = new Map<number, string>();
	if (result.status !== 0) return map;
	for (const line of result.stdout.split("\n")) {
		const match = /^\s*(\d+)\s+(.*)$/.exec(line);
		if (match === null) continue;
		const pid = Number(match[1]);
		const command = match[2]?.trim() ?? "";
		if (
			Number.isInteger(pid) &&
			pid > 0 &&
			pid !== process.pid &&
			trackedProcessPattern.test(command)
		) {
			map.set(pid, command);
		}
	}
	return map;
};

export const diffLeakedProcesses = (
	before: ReadonlyMap<number, string>,
	after: ReadonlyMap<number, string>,
): string[] => {
	const leaked: string[] = [];
	for (const [pid, command] of after) {
		if (!before.has(pid)) {
			leaked.push(`pid=${pid} ${sanitizeText(command).slice(0, 140)}`);
		}
	}
	return leaked;
};

export const readGitMetadata = (cwd: string) => {
	const runGit = (args: string[]) => {
		try {
			return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
		} catch {
			return "";
		}
	};
	return {
		sha: runGit(["rev-parse", "--short=12", "HEAD"]) || "unknown",
		branch: runGit(["rev-parse", "--abbrev-ref", "HEAD"]) || "unknown",
		dirty: runGit(["status", "--porcelain", "--untracked-files=no"]) !== "",
	};
};
