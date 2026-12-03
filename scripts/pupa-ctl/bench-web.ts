import { type ChildProcessByStdio, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import {
	type Browser,
	type BrowserContext,
	type CDPSession,
	chromium,
	type Page,
	type Request,
	type Response,
} from "@playwright/test";
import { contractVersion } from "../../packages/contract/src/version.ts";
import {
	createTestDatabase,
	stopTestPostgres,
} from "../../src/server/test-postgres.ts";
import {
	type ParsedServerTiming,
	parseServerTiming,
	readCdpPerfCounters,
	readWebPerfSnapshot,
	resetWebPerfPhases,
	type ScenarioRoundResult,
	startCdpCpuProfile,
	startCdpTrace,
	startJankMonitors,
	stopJankMonitors,
	verifyProdBuildOnPage,
} from "./bench-collect.ts";
import {
	type FixtureProfile,
	type SeededDataset,
	seedPostgresDatabase,
} from "./bench-fixtures.ts";
import { summarizeSamples } from "./bench-report.ts";
import { sanitizeText } from "./sanitize.ts";
import { repoRoot } from "./session.ts";

export type WebScenario = "cold" | "stream" | "switch";

export type WebBenchOptions = {
	profile: FixtureProfile;
	rounds: number;
	webRoot?: string;
	artifactsDir?: string;
	trace?: boolean;
	profileCpu?: boolean;
	scenarios?: readonly WebScenario[];
	managePostgres?: boolean;
	onProgress?: (line: string) => void;
};

export type WebBenchResult = {
	rounds: ScenarioRoundResult[];
	prodBuildVerified: boolean;
	artifacts: Array<{ kind: string; scenario: string; path: string }>;
	errors: string[];
};

type ArtifactRecord = { kind: string; scenario: string; path: string };

type BenchServerHandle = {
	url: string;
	pid: number;
	stop: () => Promise<void>;
	stderr: () => string;
};

type AuthenticatedSession = {
	context: BrowserContext;
	page: Page;
	cdp: CDPSession;
	close: () => Promise<void>;
};

const DEFAULT_SCENARIOS: readonly WebScenario[] = ["cold", "stream", "switch"];
const VIEWPORT = { width: 1280, height: 820 } as const;
const SERVER_STARTUP_TIMEOUT_MS = 30_000;
const SERVER_STOP_GRACE_MS = 5_000;
const MAX_STDERR_CHARS = 16_384;
const SWITCH_PASSES = 3;
const SCROLL_INTERVAL_MS = 150;
const SCROLL_UP_PX = 300;
const SERVER_ENTRY_PATH = join(
	repoRoot,
	"scripts/pupa-ctl/bench-server-entry.ts",
);

const recordMetric = (
	metrics: Record<string, number>,
	units: Record<string, string>,
	key: string,
	value: number | undefined,
	unit: string,
): void => {
	if (value === undefined || !Number.isFinite(value)) return;
	metrics[key] = value;
	units[key] = unit;
};

const normalizeScenarios = (
	scenarios: readonly WebScenario[] | undefined,
): WebScenario[] => {
	const raw =
		scenarios === undefined || scenarios.length === 0
			? DEFAULT_SCENARIOS
			: scenarios;
	const seen = new Set<WebScenario>();
	const out: WebScenario[] = [];
	for (const scenario of raw) {
		if (!seen.has(scenario)) {
			seen.add(scenario);
			out.push(scenario);
		}
	}
	return out;
};

const roomTitle = (roomIndex: number, profileName: string): string =>
	`Benchmark Room ${roomIndex + 1} (${profileName})`;

const expectedSeededMessages = (profile: FixtureProfile): number =>
	profile.messagesPerRoom + profile.completedRunsPerRoom;

const formatError = (error: unknown): string =>
	sanitizeText(error instanceof Error ? error.message : String(error));

const waitForChildExit = (
	child: ChildProcessByStdio<null, Readable, Readable>,
	timeoutMs: number,
): Promise<boolean> => {
	if (child.exitCode !== null || child.signalCode !== null) {
		return Promise.resolve(true);
	}
	return new Promise<boolean>((resolve) => {
		let done = false;
		const onExit = () => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			resolve(true);
		};
		const timer = setTimeout(() => {
			if (done) return;
			done = true;
			child.off("exit", onExit);
			resolve(false);
		}, timeoutMs);
		child.once("exit", onExit);
	});
};

const stopChildProcess = async (
	child: ChildProcessByStdio<null, Readable, Readable>,
): Promise<void> => {
	if (child.exitCode !== null || child.signalCode !== null) return;
	try {
		child.kill("SIGTERM");
	} catch {
		return;
	}
	const exitedGracefully = await waitForChildExit(child, SERVER_STOP_GRACE_MS);
	if (exitedGracefully) return;
	try {
		child.kill("SIGKILL");
	} catch {
		return;
	}
	await waitForChildExit(child, 2_000);
};

const spawnBenchServer = async ({
	databaseUrl,
	webRoot,
	dataDir,
	steps,
	intervalMs,
}: {
	databaseUrl: string;
	webRoot: string;
	dataDir: string;
	steps: number;
	intervalMs: number;
}): Promise<BenchServerHandle> => {
	const child = spawn(
		process.execPath,
		[
			SERVER_ENTRY_PATH,
			`--database-url=${databaseUrl}`,
			`--web-dir=${webRoot}`,
			`--data-dir=${dataDir}`,
			`--steps=${steps}`,
			`--interval-ms=${intervalMs}`,
		],
		{
			cwd: repoRoot,
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				...process.env,
				PUPA_SERVER_TIMING: "1",
			},
		},
	);

	let stderrBuffer = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		stderrBuffer += chunk;
		if (stderrBuffer.length > MAX_STDERR_CHARS) {
			stderrBuffer = stderrBuffer.slice(-MAX_STDERR_CHARS);
		}
	});

	let stopPromise: Promise<void> | undefined;
	const stop = () => {
		stopPromise ??= stopChildProcess(child);
		return stopPromise;
	};

	try {
		const started = await new Promise<{ url: string; pid: number }>(
			(resolve, reject) => {
				let stdoutBuffer = "";
				let settled = false;

				const cleanup = () => {
					clearTimeout(timer);
					child.stdout.off("data", onData);
					child.off("exit", onExit);
					child.off("error", onError);
				};

				const failStartup = (message: string) => {
					if (settled) return;
					settled = true;
					cleanup();
					const tail = sanitizeText(stderrBuffer.trim());
					reject(
						new Error(tail === "" ? message : `${message}\nstderr:\n${tail}`),
					);
				};

				const onData = (chunk: string) => {
					stdoutBuffer += chunk;
					const newlineIndex = stdoutBuffer.indexOf("\n");
					if (newlineIndex === -1) return;
					const firstLine = stdoutBuffer.slice(0, newlineIndex).trim();
					try {
						const parsed = JSON.parse(firstLine) as {
							url?: unknown;
							pid?: unknown;
						};
						if (
							typeof parsed.url !== "string" ||
							parsed.url === "" ||
							typeof parsed.pid !== "number"
						) {
							failStartup(
								`Unexpected bench server handshake line: ${sanitizeText(firstLine)}`,
							);
							return;
						}
						settled = true;
						cleanup();
						resolve({ url: parsed.url, pid: parsed.pid });
					} catch (error) {
						failStartup(
							`Invalid JSON from bench server stdout (${sanitizeText(firstLine)}): ${formatError(error)}`,
						);
					}
				};

				const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
					failStartup(
						`Bench server exited before ready (code=${String(code)}, signal=${String(signal)}).`,
					);
				};

				const onError = (error: Error) => {
					failStartup(`Failed to spawn bench server: ${formatError(error)}`);
				};

				const timer = setTimeout(() => {
					failStartup(
						`Timed out after ${SERVER_STARTUP_TIMEOUT_MS}ms waiting for bench server to start.`,
					);
				}, SERVER_STARTUP_TIMEOUT_MS);

				child.stdout.setEncoding("utf8");
				child.stdout.on("data", onData);
				child.once("exit", onExit);
				child.once("error", onError);
			},
		);

		return {
			url: started.url,
			pid: started.pid,
			stop,
			stderr: () => sanitizeText(stderrBuffer),
		};
	} catch (error) {
		await stop().catch(() => undefined);
		throw error;
	}
};

const createAuthenticatedSession = async ({
	browser,
	serverUrl,
	sessionToken,
	errors,
	scenarioLabel,
}: {
	browser: Browser;
	serverUrl: string;
	sessionToken: string;
	errors: string[];
	scenarioLabel: string;
}): Promise<AuthenticatedSession> => {
	const context = await browser.newContext({
		viewport: VIEWPORT,
		locale: "zh-CN",
	});
	try {
		await context.addCookies([
			{
				name: "pupa_session",
				value: sessionToken,
				url: serverUrl,
				httpOnly: true,
				sameSite: "Lax",
			},
		]);
		const page = await context.newPage();
		page.on("pageerror", (error) => {
			errors.push(`[${scenarioLabel}] pageerror: ${formatError(error)}`);
		});
		page.on("response", (response) => {
			const status = response.status();
			if (status < 400) return;
			try {
				const { pathname } = new URL(response.url());
				if (pathname.startsWith("/api/")) {
					errors.push(
						`[${scenarioLabel}] HTTP ${status} on ${sanitizeText(pathname)}`,
					);
				}
			} catch {}
		});
		const cdp = await context.newCDPSession(page);
		await cdp.send("Performance.enable");
		const close = async () => {
			await cdp.detach().catch(() => undefined);
			await context.close().catch(() => undefined);
		};
		return { context, page, cdp, close };
	} catch (error) {
		await context.close().catch(() => undefined);
		throw error;
	}
};

const waitForAnimationFrames = async (
	page: Page,
	count: number,
): Promise<void> => {
	await page.evaluate(
		(frames) =>
			new Promise<void>((resolve) => {
				let remaining = frames;
				const step = () => {
					remaining -= 1;
					if (remaining <= 0) resolve();
					else requestAnimationFrame(step);
				};
				if (remaining <= 0) resolve();
				else requestAnimationFrame(step);
			}),
		count,
	);
};

type RoomRenderTiming = {
	roomOpenToRenderedMs?: number;
	bootToRenderedMs?: number;
};

const waitForRoomRendered = async (
	page: Page,
	options: {
		expectedMessages: number;
		expectedPath?: string;
		expectedTitle?: string;
		timeoutMs: number;
	},
): Promise<RoomRenderTiming> => {
	const handle = await page.waitForFunction(
		({ expectedMessages, expectedPath, expectedTitle }) => {
			if (
				expectedPath !== undefined &&
				window.location.pathname !== expectedPath
			) {
				return false;
			}
			if (document.querySelector(".timeline") === null) return false;
			if (expectedTitle !== undefined) {
				const heading = document
					.querySelector("h1.room-title")
					?.textContent?.trim();
				if (heading !== expectedTitle) return false;
			}
			if (document.querySelectorAll(".message").length < expectedMessages) {
				return false;
			}
			const perf = (
				window as unknown as {
					__pupaPerf?: {
						snapshot?: () => {
							marks?: Record<string, number>;
							measures?: Record<string, number>;
						};
					};
				}
			).__pupaPerf;
			const snap = perf?.snapshot?.();
			const renderedAt = snap?.marks?.["pupa:room-rendered"];
			if (renderedAt === undefined) return false;
			const now = performance.now();
			const stalledEarlier = now - renderedAt > 25;
			const roomOpenAt = snap?.marks?.["pupa:room-open"];
			const bootAt = snap?.marks?.["pupa:boot"];
			return {
				roomOpenToRenderedMs:
					stalledEarlier && roomOpenAt !== undefined
						? Math.max(0, now - roomOpenAt)
						: snap?.measures?.["pupa:room-open-to-rendered"],
				bootToRenderedMs:
					stalledEarlier && bootAt !== undefined
						? Math.max(0, now - bootAt)
						: snap?.measures?.["pupa:boot-to-rendered"],
			};
		},
		options,
		{ polling: "raf", timeout: options.timeoutMs },
	);
	try {
		const timing = (await handle.jsonValue()) as RoomRenderTiming | boolean;
		await waitForAnimationFrames(page, 2);
		return typeof timing === "object" && timing !== null ? timing : {};
	} finally {
		await handle.dispose();
	}
};

const collectGarbageTwice = async (cdp: CDPSession): Promise<void> => {
	await cdp.send("HeapProfiler.collectGarbage");
	await cdp.send("HeapProfiler.collectGarbage");
};

const readPaintAndNavigationTiming = async (page: Page) => {
	await page
		.waitForFunction(
			() => performance.getEntriesByName("first-contentful-paint").length > 0,
			undefined,
			{ timeout: 500 },
		)
		.catch(() => undefined);

	return await page.evaluate(() => {
		const fcp = performance.getEntriesByName("first-contentful-paint")[0];
		const nav = performance.getEntriesByType("navigation")[0] as
			| PerformanceNavigationTiming
			| undefined;
		return {
			fcpMs:
				fcp !== undefined && Number.isFinite(fcp.startTime)
					? fcp.startTime
					: undefined,
			navigation:
				nav === undefined
					? null
					: {
							domContentLoadedMs: nav.domContentLoadedEventEnd,
							loadEventMs: nav.loadEventEnd,
							responseStartMs: nav.responseStart,
							responseEndMs: nav.responseEnd,
							transferSize: nav.transferSize,
						},
		};
	});
};

const runColdScenario = async ({
	browser,
	serverUrl,
	seeded,
	captureTrace,
	artifactsDir,
	metrics,
	units,
	errors,
	artifacts,
	detail,
	onProdCheck,
}: {
	browser: Browser;
	serverUrl: string;
	seeded: SeededDataset;
	captureTrace: boolean;
	artifactsDir: string | undefined;
	metrics: Record<string, number>;
	units: Record<string, string>;
	errors: string[];
	artifacts: ArtifactRecord[];
	detail: Record<string, unknown>;
	onProdCheck: (ok: boolean, reason?: string) => void;
}): Promise<void> => {
	const session = await createAuthenticatedSession({
		browser,
		serverUrl,
		sessionToken: seeded.sessionToken,
		errors,
		scenarioLabel: "web.cold",
	});
	let traceHandle: Awaited<ReturnType<typeof startCdpTrace>> | undefined;
	try {
		const { page, cdp } = session;
		const eventsPath = `/api/deliveries/${seeded.primaryDeliveryId}/events`;
		const serverTimings: {
			session?: ParsedServerTiming;
			deliveries?: ParsedServerTiming;
			events?: ParsedServerTiming;
		} = {};
		const pendingTimingReads: Promise<void>[] = [];

		const onResponse = (response: Response) => {
			if (response.status() < 200 || response.status() >= 400) return;
			let pathname = "";
			try {
				pathname = new URL(response.url()).pathname;
			} catch {
				return;
			}
			const bucket =
				pathname === "/api/session"
					? "session"
					: pathname === "/api/deliveries"
						? "deliveries"
						: pathname === eventsPath
							? "events"
							: undefined;
			if (bucket === undefined) return;
			const task = response
				.headerValue("server-timing")
				.then((header) => {
					const parsed = parseServerTiming(header);
					if (Object.keys(parsed).length > 0) {
						serverTimings[bucket] = parsed;
					}
				})
				.catch(() => undefined);
			pendingTimingReads.push(task);
		};
		page.on("response", onResponse);

		if (captureTrace && artifactsDir !== undefined) {
			traceHandle = await startCdpTrace(cdp);
		}

		await page.goto(`${serverUrl}/d/${seeded.primaryDeliveryId}`, {
			waitUntil: "domcontentloaded",
			timeout: 45_000,
		});
		const coldRenderTiming = await waitForRoomRendered(page, {
			expectedMessages: expectedSeededMessages(seeded.profile),
			expectedPath: `/d/${seeded.primaryDeliveryId}`,
			expectedTitle: roomTitle(0, seeded.profile.name),
			timeoutMs: 45_000,
		});

		const paintAndNav = await readPaintAndNavigationTiming(page);
		await Promise.allSettled(pendingTimingReads);
		page.off("response", onResponse);

		const prodCheck = await verifyProdBuildOnPage(page);
		onProdCheck(prodCheck.ok, prodCheck.reason);

		const perf = await readWebPerfSnapshot(page);
		if (perf === null) {
			errors.push("[web.cold] Missing window.__pupaPerf snapshot.");
		}
		const cdpCounters = await readCdpPerfCounters(cdp);

		let coldTraceSummary: unknown;
		if (traceHandle !== undefined && artifactsDir !== undefined) {
			const tracePath = join(artifactsDir, "web-cold.trace.json");
			const activeTrace = traceHandle;
			traceHandle = undefined;
			const summary = await activeTrace.stop(tracePath);
			coldTraceSummary = summary;
			artifacts.push({
				kind: "trace",
				scenario: "web.cold",
				path: tracePath,
			});
		}

		if (perf !== null) {
			const roomOpenToRendered =
				coldRenderTiming.roomOpenToRenderedMs ??
				perf.measures["pupa:room-open-to-rendered"];
			if (roomOpenToRendered === undefined) {
				errors.push("[web.cold] Missing pupa:room-open-to-rendered measure.");
			}
			recordMetric(
				metrics,
				units,
				"web.cold.room_open_to_rendered_ms",
				roomOpenToRendered,
				"ms",
			);
			recordMetric(
				metrics,
				units,
				"web.cold.boot_to_rendered_ms",
				coldRenderTiming.bootToRenderedMs ??
					perf.measures["pupa:boot-to-rendered"],
				"ms",
			);
			recordMetric(
				metrics,
				units,
				"web.cold.boot_to_session_ms",
				perf.measures["pupa:boot-to-session"],
				"ms",
			);
			recordMetric(
				metrics,
				units,
				"web.cold.session_to_deliveries_ms",
				perf.measures["pupa:session-to-deliveries"],
				"ms",
			);
			recordMetric(
				metrics,
				units,
				"web.cold.room_open_to_feed_ms",
				perf.measures["pupa:room-open-to-feed"],
				"ms",
			);
			recordMetric(
				metrics,
				units,
				"web.cold.room_open_to_first_frame_ms",
				perf.measures["pupa:room-open-to-first-frame"],
				"ms",
			);
			recordMetric(
				metrics,
				units,
				"web.cold.phase_read_feed_frame_total_ms",
				perf.phases.readFeedFrame?.totalMs,
				"ms",
			);
			recordMetric(
				metrics,
				units,
				"web.cold.phase_reduce_room_total_ms",
				perf.phases.reduceRoom?.totalMs,
				"ms",
			);
			recordMetric(
				metrics,
				units,
				"web.cold.phase_feed_flush_total_ms",
				perf.phases.feedFlush?.totalMs,
				"ms",
			);
			recordMetric(
				metrics,
				units,
				"web.cold.phase_react_commit_total_ms",
				perf.phases.reactCommit?.totalMs,
				"ms",
			);
			recordMetric(
				metrics,
				units,
				"web.cold.phase_timeline_layout_total_ms",
				perf.phases.timelineLayout?.totalMs,
				"ms",
			);
		}

		recordMetric(metrics, units, "web.cold.fcp_ms", paintAndNav.fcpMs, "ms");
		recordMetric(
			metrics,
			units,
			"web.cold.server_deliveries_db_ms",
			serverTimings.deliveries?.db?.durMs,
			"ms",
		);
		recordMetric(
			metrics,
			units,
			"web.cold.server_events_replay_db_ms",
			serverTimings.events?.replay_db?.durMs,
			"ms",
		);
		recordMetric(
			metrics,
			units,
			"web.cold.server_events_replay_encode_ms",
			serverTimings.events?.replay_encode?.durMs,
			"ms",
		);
		recordMetric(
			metrics,
			units,
			"web.cold.server_events_total_ms",
			serverTimings.events?.total?.durMs,
			"ms",
		);
		recordMetric(
			metrics,
			units,
			"web.cold.dom_nodes",
			cdpCounters.nodes,
			"count",
		);
		recordMetric(
			metrics,
			units,
			"web.cold.js_heap_mb",
			cdpCounters.jsHeapMB,
			"MB",
		);

		detail.cold = {
			serverTimings,
			navigation: paintAndNav.navigation,
			...(coldTraceSummary === undefined ? {} : { trace: coldTraceSummary }),
		};
	} finally {
		if (traceHandle !== undefined) {
			await traceHandle.stop().catch(() => undefined);
		}
		await session.close();
	}
};

const runStreamScenario = async ({
	browser,
	serverUrl,
	seeded,
	round,
	captureTrace,
	captureCpu,
	artifactsDir,
	needProdCheck,
	metrics,
	units,
	errors,
	artifacts,
	detail,
	onProdCheck,
}: {
	browser: Browser;
	serverUrl: string;
	seeded: SeededDataset;
	round: number;
	captureTrace: boolean;
	captureCpu: boolean;
	artifactsDir: string | undefined;
	needProdCheck: boolean;
	metrics: Record<string, number>;
	units: Record<string, string>;
	errors: string[];
	artifacts: ArtifactRecord[];
	detail: Record<string, unknown>;
	onProdCheck: (ok: boolean, reason?: string) => void;
}): Promise<void> => {
	const session = await createAuthenticatedSession({
		browser,
		serverUrl,
		sessionToken: seeded.sessionToken,
		errors,
		scenarioLabel: "web.stream",
	});
	let traceHandle: Awaited<ReturnType<typeof startCdpTrace>> | undefined;
	let cpuHandle: Awaited<ReturnType<typeof startCdpCpuProfile>> | undefined;
	try {
		const { context, page, cdp } = session;
		const { profile } = seeded;
		await page.goto(`${serverUrl}/d/${seeded.primaryDeliveryId}`, {
			waitUntil: "domcontentloaded",
			timeout: 45_000,
		});
		await waitForRoomRendered(page, {
			expectedMessages: expectedSeededMessages(profile),
			expectedPath: `/d/${seeded.primaryDeliveryId}`,
			expectedTitle: roomTitle(0, profile.name),
			timeoutMs: 45_000,
		});

		if (needProdCheck) {
			const prodCheck = await verifyProdBuildOnPage(page);
			onProdCheck(prodCheck.ok, prodCheck.reason);
		}

		await resetWebPerfPhases(page);
		const beforeCdp = await readCdpPerfCounters(cdp);
		const doneMarker = `bench-done: steps=${profile.streamingSteps}`;
		const baseline = await page.evaluate((marker) => {
			const succeededGroups = document.querySelectorAll(
				'.run[data-state="succeeded"]',
			).length;
			const failedGroups = document.querySelectorAll(
				'.run[data-state="failed"], .run[data-state="cancelled"]',
			).length;
			const agentMessages = document.querySelectorAll(
				'.message[data-author="agent"]',
			);
			let markerMessages = 0;
			for (const el of agentMessages) {
				if (el.textContent?.includes(marker)) markerMessages += 1;
			}
			return {
				succeededGroups,
				failedGroups,
				agentMessages: agentMessages.length,
				markerMessages,
			};
		}, doneMarker);

		await startJankMonitors(page);
		if (captureTrace && artifactsDir !== undefined) {
			traceHandle = await startCdpTrace(cdp);
		}
		if (captureCpu && artifactsDir !== undefined) {
			cpuHandle = await startCdpCpuProfile(cdp);
		}

		const mentions = seeded.agentHandles
			.map((handle) => `@${handle}`)
			.join(" ");
		const body = `${mentions} steps=${profile.streamingSteps} every=${profile.streamingIntervalMs} bench-round=${round}`;
		const t0 = performance.now();
		const postRes = await context.request.post(
			`${serverUrl}/api/deliveries/${seeded.primaryDeliveryId}/messages`,
			{
				headers: { "X-Pupa-Contract": contractVersion.web },
				data: { body },
			},
		);
		if (!postRes.ok()) {
			const responseText = sanitizeText(await postRes.text().catch(() => ""));
			throw new Error(
				`POST /messages failed with HTTP ${postRes.status()}${responseText === "" ? "" : `: ${responseText}`}`,
			);
		}

		const streamTimeoutMs = Math.max(
			45_000,
			profile.streamingSteps * Math.max(profile.streamingIntervalMs, 10) * 6 +
				30_000,
		);
		const streamOutcome = await page.evaluate(
			({
				beforeSucceededGroups,
				beforeFailedGroups,
				beforeAgentMessages,
				beforeMarkerMessages,
				concurrentAgents,
				marker,
				timeoutMs,
				scrollIntervalMs,
				scrollUpPx,
			}) =>
				new Promise<{
					status: "done" | "failed" | "timeout";
					scrollGestures: number;
					succeededGroups: number;
					failedGroups: number;
					agentMessages: number;
					markerMessages: number;
				}>((resolve) => {
					const timeline = document.querySelector<HTMLElement>(".timeline");
					let scrolledUp = false;
					let scrollGestures = 0;
					let settled = false;

					const inspect = () => {
						const succeededGroups = document.querySelectorAll(
							'.run[data-state="succeeded"]',
						).length;
						const failedGroups = document.querySelectorAll(
							'.run[data-state="failed"], .run[data-state="cancelled"]',
						).length;
						const agentEls = document.querySelectorAll(
							'.message[data-author="agent"]',
						);
						let markerMessages = 0;
						for (const el of agentEls) {
							if (el.textContent?.includes(marker)) markerMessages += 1;
						}
						return {
							succeededGroups,
							failedGroups,
							agentMessages: agentEls.length,
							markerMessages,
						};
					};

					let observer: MutationObserver | undefined;
					let scrollTimer: ReturnType<typeof setInterval> | undefined;
					let checkTimer: ReturnType<typeof setInterval> | undefined;
					let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

					const finish = (
						status: "done" | "failed" | "timeout",
						counts: ReturnType<typeof inspect>,
					) => {
						if (settled) return;
						settled = true;
						observer?.disconnect();
						if (scrollTimer !== undefined) clearInterval(scrollTimer);
						if (checkTimer !== undefined) clearInterval(checkTimer);
						if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
						if (timeline !== null) {
							timeline.scrollTop = timeline.scrollHeight;
						}
						resolve({ status, scrollGestures, ...counts });
					};

					const check = () => {
						const counts = inspect();
						if (counts.failedGroups > beforeFailedGroups) {
							finish("failed", counts);
							return;
						}
						if (
							counts.succeededGroups >= beforeSucceededGroups + 1 &&
							counts.agentMessages >= beforeAgentMessages + concurrentAgents &&
							counts.markerMessages >= beforeMarkerMessages + concurrentAgents
						) {
							finish("done", counts);
						}
					};

					check();
					if (settled) return;

					observer = new MutationObserver(() => {
						check();
					});
					observer.observe(timeline ?? document.body, {
						childList: true,
						subtree: true,
						attributes: true,
						attributeFilter: ["data-state"],
						characterData: true,
					});

					scrollTimer = setInterval(() => {
						if (timeline === null) return;
						const maxScroll = Math.max(
							0,
							timeline.scrollHeight - timeline.clientHeight,
						);
						if (maxScroll <= 0) return;
						if (scrolledUp) {
							timeline.scrollTop = timeline.scrollHeight;
						} else {
							timeline.scrollTop = Math.max(0, maxScroll - scrollUpPx);
						}
						scrolledUp = !scrolledUp;
						scrollGestures += 1;
					}, scrollIntervalMs);

					checkTimer = setInterval(check, 200);
					timeoutTimer = setTimeout(() => {
						finish("timeout", inspect());
					}, timeoutMs);
				}),
			{
				beforeSucceededGroups: baseline.succeededGroups,
				beforeFailedGroups: baseline.failedGroups,
				beforeAgentMessages: baseline.agentMessages,
				beforeMarkerMessages: baseline.markerMessages,
				concurrentAgents: profile.concurrentAgents,
				marker: doneMarker,
				timeoutMs: streamTimeoutMs,
				scrollIntervalMs: SCROLL_INTERVAL_MS,
				scrollUpPx: SCROLL_UP_PX,
			},
		);

		const streamTotalMs = performance.now() - t0;
		await waitForAnimationFrames(page, 1);

		const jank = await stopJankMonitors(page);
		const afterCdp = await readCdpPerfCounters(cdp);
		const perf = await readWebPerfSnapshot(page);

		if (streamOutcome.status !== "done") {
			errors.push(
				`[web.stream] Streaming did not complete cleanly (status=${streamOutcome.status}, succeededGroups=${streamOutcome.succeededGroups}/${baseline.succeededGroups + 1}, failedGroups=${streamOutcome.failedGroups}, agentMessages=${streamOutcome.agentMessages}/${baseline.agentMessages + profile.concurrentAgents}, markerMessages=${streamOutcome.markerMessages}/${baseline.markerMessages + profile.concurrentAgents}).`,
			);
		}
		if (perf === null) {
			errors.push("[web.stream] Missing window.__pupaPerf snapshot.");
		}

		let streamTraceSummary:
			| Awaited<ReturnType<Awaited<ReturnType<typeof startCdpTrace>>["stop"]>>
			| undefined;
		if (traceHandle !== undefined && artifactsDir !== undefined) {
			const tracePath = join(artifactsDir, "web-stream.trace.json");
			const activeTrace = traceHandle;
			traceHandle = undefined;
			streamTraceSummary = await activeTrace.stop(tracePath);
			artifacts.push({
				kind: "trace",
				scenario: "web.stream",
				path: tracePath,
			});
			recordMetric(
				metrics,
				units,
				"web.stream.trace_forced_reflow_count",
				streamTraceSummary.forcedReflowCount,
				"count",
			);
			recordMetric(
				metrics,
				units,
				"web.stream.trace_layout_ms",
				streamTraceSummary.layoutMs,
				"ms",
			);
		}

		let cpuSummary: unknown;
		if (cpuHandle !== undefined && artifactsDir !== undefined) {
			const cpuPath = join(artifactsDir, "web-stream.cpuprofile");
			const activeCpu = cpuHandle;
			cpuHandle = undefined;
			cpuSummary = await activeCpu.stop(cpuPath);
			artifacts.push({
				kind: "cpuprofile",
				scenario: "web.stream",
				path: cpuPath,
			});
		}

		recordMetric(
			metrics,
			units,
			"web.stream.stream_total_ms",
			streamTotalMs,
			"ms",
		);
		recordMetric(metrics, units, "web.stream.raf_p50_ms", jank.rafP50Ms, "ms");
		recordMetric(metrics, units, "web.stream.raf_p95_ms", jank.rafP95Ms, "ms");
		recordMetric(metrics, units, "web.stream.raf_p99_ms", jank.rafP99Ms, "ms");
		recordMetric(metrics, units, "web.stream.raf_max_ms", jank.rafMaxMs, "ms");
		recordMetric(
			metrics,
			units,
			"web.stream.raf_dropped_16ms_count",
			jank.rafDropped16Count,
			"count",
		);
		recordMetric(
			metrics,
			units,
			"web.stream.raf_dropped_33ms_count",
			jank.rafDropped33Count,
			"count",
		);
		recordMetric(
			metrics,
			units,
			"web.stream.raf_dropped_50ms_count",
			jank.rafDropped50Count,
			"count",
		);
		recordMetric(
			metrics,
			units,
			"web.stream.loaf_count",
			jank.loafCount,
			"count",
		);
		recordMetric(
			metrics,
			units,
			"web.stream.loaf_max_ms",
			jank.loafMaxMs,
			"ms",
		);
		recordMetric(
			metrics,
			units,
			"web.stream.loaf_blocking_ms",
			jank.loafBlockingMs,
			"ms",
		);
		recordMetric(
			metrics,
			units,
			"web.stream.loaf_style_layout_ms",
			jank.loafStyleLayoutMs,
			"ms",
		);

		if (perf !== null) {
			recordMetric(
				metrics,
				units,
				"web.stream.phase_read_feed_frame_total_ms",
				perf.phases.readFeedFrame?.totalMs,
				"ms",
			);
			recordMetric(
				metrics,
				units,
				"web.stream.phase_read_feed_frame_p95_ms",
				perf.phases.readFeedFrame?.p95Ms,
				"ms",
			);
			recordMetric(
				metrics,
				units,
				"web.stream.phase_reduce_room_total_ms",
				perf.phases.reduceRoom?.totalMs,
				"ms",
			);
			recordMetric(
				metrics,
				units,
				"web.stream.phase_reduce_room_p95_ms",
				perf.phases.reduceRoom?.p95Ms,
				"ms",
			);
			recordMetric(
				metrics,
				units,
				"web.stream.phase_feed_flush_total_ms",
				perf.phases.feedFlush?.totalMs,
				"ms",
			);
			recordMetric(
				metrics,
				units,
				"web.stream.phase_feed_flush_p95_ms",
				perf.phases.feedFlush?.p95Ms,
				"ms",
			);
			recordMetric(
				metrics,
				units,
				"web.stream.phase_react_commit_total_ms",
				perf.phases.reactCommit?.totalMs,
				"ms",
			);
			recordMetric(
				metrics,
				units,
				"web.stream.phase_react_commit_p95_ms",
				perf.phases.reactCommit?.p95Ms,
				"ms",
			);
			recordMetric(
				metrics,
				units,
				"web.stream.phase_timeline_layout_total_ms",
				perf.phases.timelineLayout?.totalMs,
				"ms",
			);
			recordMetric(
				metrics,
				units,
				"web.stream.phase_timeline_layout_p95_ms",
				perf.phases.timelineLayout?.p95Ms,
				"ms",
			);
		}

		recordMetric(
			metrics,
			units,
			"web.stream.cdp_layout_count",
			Math.max(0, afterCdp.layoutCount - beforeCdp.layoutCount),
			"count",
		);
		recordMetric(
			metrics,
			units,
			"web.stream.cdp_layout_ms",
			Math.max(0, afterCdp.layoutMs - beforeCdp.layoutMs),
			"ms",
		);
		recordMetric(
			metrics,
			units,
			"web.stream.cdp_recalc_style_count",
			Math.max(0, afterCdp.recalcStyleCount - beforeCdp.recalcStyleCount),
			"count",
		);
		recordMetric(
			metrics,
			units,
			"web.stream.cdp_recalc_style_ms",
			Math.max(0, afterCdp.recalcStyleMs - beforeCdp.recalcStyleMs),
			"ms",
		);
		recordMetric(
			metrics,
			units,
			"web.stream.cdp_script_ms",
			Math.max(0, afterCdp.scriptMs - beforeCdp.scriptMs),
			"ms",
		);
		recordMetric(
			metrics,
			units,
			"web.stream.js_heap_mb",
			afterCdp.jsHeapMB,
			"MB",
		);

		detail.stream = {
			status: streamOutcome.status,
			scrollGestures: streamOutcome.scrollGestures,
			rafFrames: jank.rafFrames,
			loafSupported: jank.loafSupported,
			...(streamTraceSummary === undefined
				? {}
				: { trace: streamTraceSummary }),
			...(cpuSummary === undefined ? {} : { cpuTop: cpuSummary }),
		};
	} finally {
		if (traceHandle !== undefined) {
			await traceHandle.stop().catch(() => undefined);
		}
		if (cpuHandle !== undefined && artifactsDir !== undefined) {
			await cpuHandle
				.stop(join(artifactsDir, "web-stream-aborted.cpuprofile"))
				.catch(() => undefined);
		}
		await session.close();
	}
};

const isEventsRequest = (request: Request): boolean => {
	try {
		const { pathname } = new URL(request.url());
		return /^\/api\/deliveries\/[^/]+\/events$/.test(pathname);
	} catch {
		return false;
	}
};

const runSwitchScenario = async ({
	browser,
	serverUrl,
	seeded,
	needProdCheck,
	metrics,
	units,
	errors,
	detail,
	onProdCheck,
}: {
	browser: Browser;
	serverUrl: string;
	seeded: SeededDataset;
	needProdCheck: boolean;
	metrics: Record<string, number>;
	units: Record<string, string>;
	errors: string[];
	detail: Record<string, unknown>;
	onProdCheck: (ok: boolean, reason?: string) => void;
}): Promise<void> => {
	const session = await createAuthenticatedSession({
		browser,
		serverUrl,
		sessionToken: seeded.sessionToken,
		errors,
		scenarioLabel: "web.switch",
	});
	try {
		const { page, cdp } = session;
		await cdp.send("HeapProfiler.enable");

		const activeEventStreams = new Set<Request>();
		let totalEventStreamsOpened = 0;
		let peakOpenEventStreams = 0;

		const onRequest = (request: Request) => {
			if (!isEventsRequest(request)) return;
			activeEventStreams.add(request);
			totalEventStreamsOpened += 1;
			peakOpenEventStreams = Math.max(
				peakOpenEventStreams,
				activeEventStreams.size,
			);
		};
		const onRequestDone = (request: Request) => {
			activeEventStreams.delete(request);
		};
		page.on("request", onRequest);
		page.on("requestfinished", onRequestDone);
		page.on("requestfailed", onRequestDone);

		const { profile, deliveryIds } = seeded;
		const firstDeliveryId = deliveryIds[0];
		if (firstDeliveryId === undefined) {
			throw new Error("Seeded dataset has no deliveries for switch scenario.");
		}
		const expectedMessages = expectedSeededMessages(profile);

		await page.goto(`${serverUrl}/d/${firstDeliveryId}`, {
			waitUntil: "domcontentloaded",
			timeout: 45_000,
		});
		await waitForRoomRendered(page, {
			expectedMessages,
			expectedPath: `/d/${firstDeliveryId}`,
			expectedTitle: roomTitle(0, profile.name),
			timeoutMs: 45_000,
		});

		if (needProdCheck) {
			const prodCheck = await verifyProdBuildOnPage(page);
			onProdCheck(prodCheck.ok, prodCheck.reason);
		}

		await collectGarbageTwice(cdp);
		const heapBeforeMB = (await readCdpPerfCounters(cdp)).jsHeapMB;
		let heapPeakMB = heapBeforeMB;
		const switchDurationsMs: number[] = [];

		if (deliveryIds.length >= 2) {
			const passOrder = [
				...Array.from({ length: deliveryIds.length - 1 }, (_, idx) => idx + 1),
				0,
			];
			for (let pass = 0; pass < SWITCH_PASSES; pass += 1) {
				for (const targetIdx of passOrder) {
					const targetId = deliveryIds[targetIdx];
					if (targetId === undefined) continue;
					const link = page.locator(`a[href="/d/${targetId}"]`);
					await link.waitFor({ state: "visible", timeout: 15_000 });
					const switchStart = performance.now();
					await link.click();
					await waitForRoomRendered(page, {
						expectedMessages,
						expectedPath: `/d/${targetId}`,
						expectedTitle: roomTitle(targetIdx, profile.name),
						timeoutMs: 45_000,
					});
					switchDurationsMs.push(performance.now() - switchStart);
					const counters = await readCdpPerfCounters(cdp);
					heapPeakMB = Math.max(heapPeakMB, counters.jsHeapMB);
				}
			}
		}

		await delay(200);
		await collectGarbageTwice(cdp);
		const afterGc = await readCdpPerfCounters(cdp);
		const heapAfterGcMB = afterGc.jsHeapMB;
		const heapGrowthMB = heapAfterGcMB - heapBeforeMB;

		page.off("request", onRequest);
		page.off("requestfinished", onRequestDone);
		page.off("requestfailed", onRequestDone);

		const switchStats = summarizeSamples(switchDurationsMs);
		recordMetric(
			metrics,
			units,
			"web.switch.switch_p50_ms",
			switchStats.p50,
			"ms",
		);
		recordMetric(
			metrics,
			units,
			"web.switch.switch_p95_ms",
			switchStats.p95,
			"ms",
		);
		recordMetric(
			metrics,
			units,
			"web.switch.switch_max_ms",
			switchStats.max,
			"ms",
		);
		recordMetric(
			metrics,
			units,
			"web.switch.heap_before_mb",
			heapBeforeMB,
			"MB",
		);
		recordMetric(metrics, units, "web.switch.heap_peak_mb", heapPeakMB, "MB");
		recordMetric(
			metrics,
			units,
			"web.switch.heap_after_gc_mb",
			heapAfterGcMB,
			"MB",
		);
		recordMetric(
			metrics,
			units,
			"web.switch.heap_growth_mb",
			heapGrowthMB,
			"MB",
		);
		recordMetric(
			metrics,
			units,
			"web.switch.dom_nodes_after",
			afterGc.nodes,
			"count",
		);

		detail.switch = {
			switchCount: switchDurationsMs.length,
			passes: SWITCH_PASSES,
			openEventStreamsAfter: activeEventStreams.size,
			peakOpenEventStreams,
			totalEventStreamsOpened,
		};
	} finally {
		await session.close();
	}
};

export const runWebBench = async (
	options: WebBenchOptions,
): Promise<WebBenchResult> => {
	if (!Number.isInteger(options.rounds) || options.rounds < 1) {
		throw new Error(
			`Invalid rounds: ${options.rounds} (expected integer >= 1).`,
		);
	}
	const webRoot = options.webRoot ?? join(repoRoot, "dist/web");
	const indexHtml = join(webRoot, "index.html");
	if (!existsSync(indexHtml)) {
		throw new Error(
			`Missing production web build at ${indexHtml}. Run "pnpm build" first.`,
		);
	}

	const scenarios = normalizeScenarios(options.scenarios);
	const managePostgres = options.managePostgres ?? true;
	const emit = options.onProgress ?? (() => undefined);

	const measuredRounds: ScenarioRoundResult[] = [];
	const allArtifacts: ArtifactRecord[] = [];
	const allErrors: string[] = [];
	let checkedProdBuild = false;
	let allProdChecksPassed = true;

	let browser: Browser | undefined;
	try {
		browser = await chromium.launch({ channel: "chrome", headless: true });

		for (let round = 0; round <= options.rounds; round += 1) {
			const isWarmup = round === 0;
			const label = isWarmup ? "warmup" : `round ${round}/${options.rounds}`;
			emit(`[web] ${label}: preparing ephemeral PostgreSQL fixture`);

			const tempDir = mkdtempSync(join(tmpdir(), "pupa-bench-web-"));
			const workspaceDir = join(tempDir, "workspace");
			const serverDataDir = join(tempDir, "server-data");
			mkdirSync(workspaceDir, { recursive: true });
			mkdirSync(serverDataDir, { recursive: true });

			let server: BenchServerHandle | undefined;
			const roundMetrics: Record<string, number> = {};
			const roundUnits: Record<string, string> = {};
			const roundErrors: string[] = [];
			const roundArtifacts: ArtifactRecord[] = [];
			const roundDetail: Record<string, unknown> = {};
			let roundProdChecked = false;
			let roundProdOk = true;

			const recordProdCheck = (ok: boolean, reason?: string) => {
				roundProdChecked = true;
				if (!isWarmup) checkedProdBuild = true;
				if (!ok) {
					roundProdOk = false;
					if (!isWarmup) allProdChecksPassed = false;
					roundErrors.push(
						reason ?? "Production build verification failed on page.",
					);
				}
			};

			try {
				const dbUrl = await createTestDatabase();
				const seeded = await seedPostgresDatabase(dbUrl, {
					profile: options.profile,
					workspaceDir,
				});
				server = await spawnBenchServer({
					databaseUrl: dbUrl,
					webRoot,
					dataDir: serverDataDir,
					steps: options.profile.streamingSteps,
					intervalMs: options.profile.streamingIntervalMs,
				});

				const captureArtifactsThisRound =
					!isWarmup && round === 1 && options.artifactsDir !== undefined;

				for (const scenario of scenarios) {
					emit(`[web] ${label}: running ${scenario}`);
					try {
						if (scenario === "cold") {
							await runColdScenario({
								browser,
								serverUrl: server.url,
								seeded,
								captureTrace:
									captureArtifactsThisRound && Boolean(options.trace),
								artifactsDir: options.artifactsDir,
								metrics: roundMetrics,
								units: roundUnits,
								errors: roundErrors,
								artifacts: roundArtifacts,
								detail: roundDetail,
								onProdCheck: recordProdCheck,
							});
						} else if (scenario === "stream") {
							await runStreamScenario({
								browser,
								serverUrl: server.url,
								seeded,
								round,
								captureTrace:
									captureArtifactsThisRound && Boolean(options.trace),
								captureCpu:
									captureArtifactsThisRound && Boolean(options.profileCpu),
								artifactsDir: options.artifactsDir,
								needProdCheck: !roundProdChecked,
								metrics: roundMetrics,
								units: roundUnits,
								errors: roundErrors,
								artifacts: roundArtifacts,
								detail: roundDetail,
								onProdCheck: recordProdCheck,
							});
						} else {
							await runSwitchScenario({
								browser,
								serverUrl: server.url,
								seeded,
								needProdCheck: !roundProdChecked,
								metrics: roundMetrics,
								units: roundUnits,
								errors: roundErrors,
								detail: roundDetail,
								onProdCheck: recordProdCheck,
							});
						}
					} catch (error) {
						roundErrors.push(`[web.${scenario}] ${formatError(error)}`);
					}
				}
			} catch (error) {
				roundErrors.push(`[web.setup] ${formatError(error)}`);
			} finally {
				await server?.stop().catch(() => undefined);
				rmSync(tempDir, { recursive: true, force: true });
			}

			if (!isWarmup) {
				const roundResult: ScenarioRoundResult = {
					round,
					metrics: roundMetrics,
					units: roundUnits,
					errors: roundErrors,
					prodBuildVerified: roundProdChecked && roundProdOk,
					...(roundArtifacts.length > 0 ? { artifacts: roundArtifacts } : {}),
					detail: roundDetail,
				};
				measuredRounds.push(roundResult);
				allArtifacts.push(...roundArtifacts);
				allErrors.push(...roundErrors);
			}
		}
	} finally {
		await browser?.close().catch(() => undefined);
		if (managePostgres) {
			await stopTestPostgres().catch(() => undefined);
		}
	}

	return {
		rounds: measuredRounds,
		prodBuildVerified: checkedProdBuild && allProdChecksPassed,
		artifacts: allArtifacts,
		errors: allErrors,
	};
};
