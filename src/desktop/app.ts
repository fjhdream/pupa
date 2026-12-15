import {
	existsSync,
	mkdirSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setFlagsFromString } from "node:v8";
import {
	app,
	BrowserWindow,
	clipboard,
	dialog,
	ipcMain,
	Menu,
	session,
	shell,
} from "electron";
import type { MachineProgramsReport } from "../../packages/contract/src/machine-api.ts";
import { namesOfThisComputer } from "../local/computer-names.ts";
import type { Logger } from "../runtime/log.ts";
import type { Runners } from "../runtime/runner.ts";
import type { Isolation } from "../runtime/runners/confine.ts";
import { DatabaseInUseError } from "../server/database-in-use.ts";
import { askServerUrl } from "./ask-server.ts";
import { loadDesktopConfig } from "./config.ts";
import {
	type OpenChoice,
	type RememberedChoice,
	rememberChoice,
	rememberedChoice,
	startupChoice,
} from "./data-choice.ts";
import {
	createDesktopDiagnostics,
	createRotatingFileLogger,
	type DesktopDiagnostics,
} from "./diagnostics.ts";
import { desktopIdentity } from "./identity.ts";
import { classifyLink } from "./links.ts";
import { buildApplicationMenu } from "./menu.ts";
import { openDesktopData, storedChoice } from "./open-data.ts";
import {
	cloudOrigin,
	defaultCloudOrigin,
	isTailnetHttpOrigin,
	isTailnetServerOrigin,
	parseServerUrl,
} from "./server-url.ts";
import { sessionPartition } from "./session-partition.ts";
import { readLoginShellEnvironment, startedFromShell } from "./shell-env.ts";
import {
	createStartupPerf,
	type ProcessMetricSnapshot,
	parseSpawnEpoch,
	type StartupPerf,
} from "./startup-perf.ts";
import { createDesktopUpdater, type DesktopUpdateOptions } from "./updater.ts";

const preloadScript = fileURLToPath(new URL("./preload.cjs", import.meta.url));

const safeAppVersion = () => {
	try {
		return app.getVersion();
	} catch {
		return "0.0.0";
	}
};

const pathEntries = () =>
	(process.env.PATH ?? "").split(":").filter(Boolean).length;

const loadShellEnvironment = async (
	log: Logger,
): Promise<"inherited" | "probed" | "failed"> => {
	if (startedFromShell(process.env)) {
		log.info("desktop.shell_env_inherited", { pathEntries: pathEntries() });
		return "inherited";
	}
	const result = await readLoginShellEnvironment();
	if (!result.ok) {
		log.error("desktop.shell_env_failed", { reason: result.reason });
		return "failed";
	}
	Object.assign(process.env, result.env);
	log.info("desktop.shell_env_loaded", {
		variables: Object.keys(result.env).length,
		pathEntries: pathEntries(),
	});
	return "probed";
};

const snapshotAppMetrics = (): ProcessMetricSnapshot[] =>
	app.getAppMetrics().map((metric) => ({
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
	}));

const interactiveProbeScript = `(() => new Promise((resolve) => {
	const deadline = performance.now() + 10000;
	const selector = ".brand-mark, .sidebar, .composer, .auth-card";
	let done = false;
	let timer = 0;
	const finish = (matched) => {
		if (done) return;
		done = true;
		clearTimeout(timer);
		let webPerf;
		try {
			const perf = window.__pupaPerf;
			const raw = perf && typeof perf.snapshot === "function" ? perf.snapshot() : undefined;
			if (raw && typeof raw === "object" && !Array.isArray(raw)) webPerf = raw;
		} catch {}
		resolve({ matched, webPerf });
	};
	const check = () => {
		if (done) return;
		if (document.querySelector(selector)) {
			finish(true);
			return;
		}
		if (performance.now() >= deadline) {
			finish(false);
			return;
		}
		clearTimeout(timer);
		timer = setTimeout(check, 100);
		requestAnimationFrame(check);
	};
	timer = setTimeout(check, 100);
	requestAnimationFrame(check);
}))()`;

const describeStartFailure = (error: unknown) => {
	if (error instanceof DatabaseInUseError) {
		return `另一个 Pupa 正在使用 ${error.database}。先退出它，再打开这个应用。同一份数据同一时间只能有一个 Pupa 打开。`;
	}
	return error instanceof Error ? error.message : String(error);
};

const denyPermissions = (target: Electron.Session) => {
	target.setPermissionRequestHandler((_contents, _permission, callback) => {
		callback(false);
	});
	target.setPermissionCheckHandler(() => false);
};

const openWindow = (
	url: string,
	show: boolean,
	log: Logger,
	// The data on show can change, and with it the server's origin.
	currentOrigin: () => string,
	partition: string,
	desktopDiag: DesktopDiagnostics,
	startupPerf?: StartupPerf,
) => {
	denyPermissions(session.fromPartition(partition));
	const win = new BrowserWindow({
		width: 1280,
		height: 820,
		minWidth: 480,
		minHeight: 480,
		show: false,
		titleBarStyle: "hidden",
		titleBarOverlay: true,
		trafficLightPosition: { x: 18, y: 21 },
		webPreferences: {
			partition,
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			preload: preloadScript,
		},
	});
	startupPerf?.mark("window_created");
	const follow = (target: string) => {
		const action = classifyLink(target, currentOrigin());
		if (action === "open-in-browser") {
			shell.openExternal(target).catch((error: unknown) => {
				log.error("desktop.open_link_failed", { error });
			});
		}
		return action;
	};
	win.webContents.setWindowOpenHandler(({ url: target }) => {
		if (follow(target) === "stay") void win.loadURL(target);
		return { action: "deny" };
	});
	win.webContents.on("will-navigate", (event) => {
		if (follow(event.url) !== "stay") event.preventDefault();
	});
	win.webContents.on("did-change-theme-color", (_event, color) => {
		if (color !== null) win.setBackgroundColor(color);
	});
	win.webContents.on("render-process-gone", (_event, details) => {
		const info = { reason: details.reason, exitCode: details.exitCode };
		log.error("desktop.render_process_gone", info);
		desktopDiag.recordAlert(
			"desktop.render_process_gone",
			"render_process_gone",
			info,
		);
	});
	win.webContents.on(
		"did-fail-load",
		(_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
			if (errorCode === -3) return;
			const info = { errorCode, errorDescription, validatedURL, isMainFrame };
			log.error("desktop.did_fail_load", info);
			desktopDiag.recordAlert("desktop.did_fail_load", "did_fail_load", info);
		},
	);
	let readyToShowFired = false;
	let interactiveDone = false;
	let quitTimer: ReturnType<typeof setTimeout> | undefined;
	const finalizePerfOut = (perfOut: string) => {
		try {
			startupPerf?.writeSummaryFile(perfOut);
		} catch (error) {
			log.error("desktop.startup_perf_write_failed", { error });
		}
		if (
			process.env.PUPA_PERF_EXIT_AFTER_INTERACTIVE === "1" &&
			interactiveDone &&
			readyToShowFired
		) {
			clearTimeout(quitTimer);
			app.quit();
		}
	};
	if (show || startupPerf !== undefined) {
		win.once("ready-to-show", () => {
			readyToShowFired = true;
			startupPerf?.mark("ready_to_show");
			if (show) win.show();
			const perfOut = process.env.PUPA_PERF_OUT?.trim();
			if (interactiveDone && perfOut !== undefined && perfOut !== "") {
				finalizePerfOut(perfOut);
			}
		});
	}
	if (startupPerf !== undefined) {
		win.webContents.once("did-finish-load", () => {
			startupPerf.mark("did_finish_load");
			log.info("desktop.startup_perf", startupPerf.summary());
			const perfOut = process.env.PUPA_PERF_OUT?.trim();
			if (perfOut === undefined || perfOut === "") return;
			try {
				startupPerf.writeSummaryFile(perfOut);
			} catch (error) {
				log.error("desktop.startup_perf_write_failed", { error });
			}
			if (win.isDestroyed()) return;
			void win.webContents
				.executeJavaScript(interactiveProbeScript)
				.then((result: unknown) => {
					const probe =
						result !== null && typeof result === "object"
							? (result as { matched?: unknown; webPerf?: unknown })
							: {};
					if (probe.matched === true) {
						startupPerf.mark("renderer_interactive");
					}
					if (
						probe.webPerf !== null &&
						typeof probe.webPerf === "object" &&
						!Array.isArray(probe.webPerf)
					) {
						startupPerf.setWebPerf(probe.webPerf as Record<string, unknown>);
					}
					startupPerf.setAppMetrics(snapshotAppMetrics());
					const summary = startupPerf.summary();
					log.info("desktop.startup_interactive", summary);
					interactiveDone = true;
					finalizePerfOut(perfOut);
					if (
						process.env.PUPA_PERF_EXIT_AFTER_INTERACTIVE === "1" &&
						!readyToShowFired
					) {
						quitTimer = setTimeout(() => app.quit(), 2000);
					}
				})
				.catch((error: unknown) => {
					if (!win.isDestroyed()) {
						log.error("desktop.startup_interactive_failed", { error });
						if (process.env.PUPA_PERF_EXIT_AFTER_INTERACTIVE === "1") {
							app.quit();
						}
					}
				});
		});
	}
	startupPerf?.mark("load_url_start");
	void win.loadURL(url);
	return win;
};

export type DesktopOptions = {
	// Run agents on this computer, for the server and for its machine.
	runners: (isolation: Isolation, workspacesRoot: string) => Runners;
	probe?: (signal: AbortSignal) => Promise<MachineProgramsReport["programs"]>;
	show: boolean;
	update?: DesktopUpdateOptions | false;
};

const choiceKey = (choice: OpenChoice) =>
	choice.data === "server" ? `server\t${choice.serverUrl}` : choice.data;

const readExplicitTailnetHttpChoice = (
	file: string,
): { choice: RememberedChoice; origin: string } | undefined => {
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
		if (raw === null || typeof raw !== "object") return undefined;
		const record = raw as Record<string, unknown>;
		if (record.allowTailnetHttp !== true) return undefined;
		if (typeof record.serverUrl !== "string") return undefined;
		const parsed = parseServerUrl(record.serverUrl, {
			allowTailnetHttp: true,
		});
		if (!parsed.ok || !isTailnetHttpOrigin(parsed.origin)) return undefined;
		const data =
			record.data === "server" ||
			record.data === "database" ||
			record.data === "this-computer"
				? record.data
				: undefined;
		if (data === undefined) return undefined;
		return {
			choice: { data, serverUrl: parsed.origin },
			origin: parsed.origin,
		};
	} catch {
		return undefined;
	}
};

const showWindowMessageBox = (options: Electron.MessageBoxOptions) => {
	const parent =
		BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
	return parent !== undefined && !parent.isDestroyed()
		? dialog.showMessageBox(parent, options)
		: dialog.showMessageBox(options);
};

const reportDesktopFailure = (
	desktopDiag: DesktopDiagnostics,
	title: string,
	error: unknown,
) =>
	desktopDiag.reportBootFailure({
		title,
		detail: describeStartFailure(error),
		error,
		code:
			error instanceof DatabaseInUseError ? "database_in_use" : "boot_failed",
		appReady: app.isReady(),
		dialog: {
			showErrorBox: (t, content) => dialog.showErrorBox(t, content),
			showMessageBox: showWindowMessageBox,
		},
		clipboard,
	});

const startDesktop = async (
	{ runners, probe, show, update }: DesktopOptions,
	startupPerf: StartupPerf,
	desktopDiag: DesktopDiagnostics,
) => {
	// A startup dialog can be the only window. Without this, closing it quits
	// the app before this computer's own window exists.
	app.on("window-all-closed", () => {});
	const userData = app.getPath("userData");
	const logPath = join(userData, "logs", "pupa.log");
	desktopDiag.setUserData(userData);
	desktopDiag.setLogPath(logPath);
	mkdirSync(join(userData, "logs"), { recursive: true });
	const log = createRotatingFileLogger(logPath);
	app.on("child-process-gone", (_event, details) => {
		const info = {
			type: details.type,
			reason: details.reason,
			exitCode: details.exitCode,
		};
		log.error("desktop.child_process_gone", {
			...info,
			serviceName: details.serviceName,
		});
		desktopDiag.recordAlert("desktop.child_process_gone", "boot_failed", info);
	});
	process.on("unhandledRejection", (reason) => {
		log.error("desktop.unhandled_rejection", { error: reason });
		desktopDiag.recordAlert("desktop.unhandled_rejection", "boot_failed", {
			error: reason,
		});
	});
	let handlingUncaughtException = false;
	process.on("uncaughtException", (error) => {
		if (handlingUncaughtException) return;
		handlingUncaughtException = true;
		try {
			log.error("desktop.uncaught_exception", { error });
		} catch {}
		try {
			desktopDiag.recordUncaughtException(error);
		} catch {}
		app.exit(1);
	});
	let activeOrigin = (): string | undefined => undefined;
	desktopDiag.registerDesktopDiagIpc(ipcMain, clipboard, () => activeOrigin());
	startupPerf.mark("shell_env_start");
	const shellEnvMode = await loadShellEnvironment(log);
	startupPerf.setShellEnvMode(shellEnvMode);
	desktopDiag.setShellEnvMode(shellEnvMode);
	desktopDiag.setPathEntries(pathEntries());
	if (shellEnvMode === "failed") {
		desktopDiag.recordAlert("desktop.shell_env_failed", "shell_env_failed", {
			pathEntries: pathEntries(),
		});
	}
	startupPerf.mark("shell_env_done");
	const local = loadDesktopConfig(process.env, userData);
	const choiceFile = join(userData, "data-choice.json");
	const askAgainFile = join(userData, "ask-again");
	const explicitTailnetHttp = readExplicitTailnetHttpChoice(choiceFile);
	const remembered =
		explicitTailnetHttp?.choice ?? rememberedChoice(choiceFile);
	const tailnetHttpAllowedOrigins = new Set<string>(
		explicitTailnetHttp === undefined ? [] : [explicitTailnetHttp.origin],
	);
	startupPerf.mark("config_loaded");
	const clearAskAgain = () => {
		try {
			unlinkSync(askAgainFile);
		} catch {}
	};
	const recordConfirmedOrigin = (origin: string) => {
		if (isTailnetHttpOrigin(origin)) {
			tailnetHttpAllowedOrigins.add(origin);
		}
	};
	const saveChoice = (choice: OpenChoice) => {
		const stored = storedChoice(choice, keptServerUrl);
		if (
			stored.serverUrl !== undefined &&
			isTailnetHttpOrigin(stored.serverUrl) &&
			tailnetHttpAllowedOrigins.has(stored.serverUrl)
		) {
			writeFileSync(
				choiceFile,
				`${JSON.stringify({ ...stored, allowTailnetHttp: true })}\n`,
			);
			return;
		}
		rememberChoice(choiceFile, stored);
	};
	const workspacesRoot = join(app.getPath("documents"), "Pupa", "workspaces");
	const agents = runners(local.isolation, workspacesRoot);
	const names = namesOfThisComputer();
	const probed = probe === undefined ? {} : { probe };
	let keptServerUrl = remembered?.serverUrl;
	let switching = false;
	let asking = false;
	let quitting = false;
	let manualCheckDialog: Promise<void> | undefined;
	let remoteFollow:
		| { reconnectNeeded(): boolean; reconnect(): boolean }
		| undefined;
	let refreshMenu = () => {};

	const updater =
		update === false
			? undefined
			: createDesktopUpdater({
					currentVersion: update?.currentVersion ?? app.getVersion(),
					arch: update?.arch,
					platform: update?.platform,
					isPackaged: update?.isPackaged ?? app.isPackaged,
					execPath: update?.execPath,
					bundlePath: update?.bundlePath,
					updateUrl: update?.updateUrl,
					env: update?.env ?? process.env,
					ghCommand: update?.ghCommand,
					ghTimeoutMs: update?.ghTimeoutMs,
					fetch: update?.fetch,
					initialDelayMs: update?.initialDelayMs,
					intervalMs: update?.intervalMs,
					parentPid: update?.parentPid,
					log,
					onChange: () => refreshMenu(),
				});

	const autoCheckEnabled =
		updater !== undefined &&
		(update !== false && update?.enabled !== undefined
			? update.enabled
			: (update !== false && update?.bundlePath !== undefined) ||
				(update !== false && update?.isPackaged !== undefined
					? update.isPackaged
					: app.isPackaged));

	const installUpdateAndRestart = () => {
		if (updater?.markRelaunchOnQuit()) {
			app.quit();
		}
	};

	const checkForUpdatesManually = () => {
		if (updater === undefined || quitting) return Promise.resolve();
		if (manualCheckDialog !== undefined) return manualCheckDialog;
		manualCheckDialog = (async () => {
			const outcome = await updater.check();
			if (quitting) return;
			switch (outcome.kind) {
				case "up-to-date": {
					await showWindowMessageBox({
						type: "info",
						message: "已经是最新版本",
						detail: `当前运行的 Pupa v${outcome.currentVersion} 已是最新版本。`,
						buttons: ["好"],
					});
					return;
				}
				case "ready": {
					const { response } = await showWindowMessageBox({
						type: "info",
						message: `Pupa v${outcome.version} 已准备好安装`,
						detail:
							"重启后将替换为新版本。如果现在不重启，退出 Pupa 时也会完成更新。",
						buttons: ["立即重启", "稍后"],
						defaultId: 0,
						cancelId: 1,
					});
					if (response === 0 && !quitting) installUpdateAndRestart();
					return;
				}
				case "error": {
					await showWindowMessageBox({
						type: "warning",
						message: "检查更新失败",
						detail: outcome.message,
						buttons: ["好"],
					});
					return;
				}
				default: {
					const unreachable: never = outcome;
					return unreachable;
				}
			}
		})().finally(() => {
			manualCheckDialog = undefined;
		});
		return manualCheckDialog;
	};

	const noteUnencrypted = (choice: OpenChoice) => {
		if (choice.data !== "server") return;
		const parsed = parseServerUrl(choice.serverUrl, {
			allowTailnetHttp: tailnetHttpAllowedOrigins.has(choice.serverUrl),
		});
		if (!parsed.ok || !parsed.unencrypted) return;
		log.warn("desktop.unencrypted_server", {
			serverUrl: parsed.origin,
			hint: isTailnetHttpOrigin(parsed.origin)
				? "Traffic is encrypted by WireGuard, but HTTP carries no TLS and no Secure cookie. Use the server's https://*.ts.net address when available."
				: "The password, session cookie, and machine token cross the network unencrypted. Use the server's https:// address if it has one.",
		});
	};

	const open = (choice: OpenChoice) => {
		const initial = !sessionReady;
		if (initial) {
			const nextMode = choice.data === "server" ? "server" : "this-computer";
			startupPerf.setMode(nextMode);
			desktopDiag.setMode(nextMode);
			startupPerf.mark("open_data_start");
		}
		noteUnencrypted(choice);
		const openedData =
			choice.data === "server" &&
			tailnetHttpAllowedOrigins.has(choice.serverUrl)
				? (() => {
						const parsed = parseServerUrl(choice.serverUrl, {
							allowTailnetHttp: true,
						});
						if (!parsed.ok) return Promise.reject(new Error(parsed.message));
						return Promise.resolve({
							choice: { data: "server" as const, serverUrl: parsed.origin },
							url: `${parsed.origin}/`,
							close: async () => {},
						});
					})()
				: openDesktopData(choice, {
						startLocal: async () => {
							const { startLocal } = await import("../local/start.ts");
							const pupa = await startLocal({
								dataDir: local.dataDir,
								webDir: local.webDir,
								port: local.port,
								runners: agents,
								...probed,
								workspacesRoot,
								...names,
								log,
							});
							return { url: pupa.entryUrl, close: pupa.close };
						},
					});
		return openedData
			.then(async (opened) => {
				if (initial && choice.data === "this-computer") {
					startupPerf.mark("start_local_done");
				}
				if (opened.choice.data !== "server") return opened;
				await app.whenReady();
				const origin = opened.choice.serverUrl;
				const [
					{ installBundledUi },
					{
						connectRemoteMachine,
						followRemoteSignIn,
						serverSessionInPartition,
					},
				] = await Promise.all([
					import("./bundled-ui.ts"),
					import("./remote-machine.ts"),
				]);
				const partition = sessionPartition(opened.choice);
				await installBundledUi(
					session.fromPartition(partition),
					origin,
					local.webDir,
				);
				const attached = await serverSessionInPartition(partition, origin);
				const followed = followRemoteSignIn({
					log,
					readCookie: attached.readCookie,
					watch: attached.watch,
					onChange: () => refreshMenu(),
					start: async (cookie, signal, confirmRevoked) => {
						const { linkLocalMachine } = await import("../machine/link.ts");
						return connectRemoteMachine({
							serverUrl: origin,
							cookie,
							machineName: names.machineName,
							workspacesRoot,
							bindingDir: join(
								userData,
								"server-machines",
								encodeURIComponent(origin),
							),
							log,
							signal,
							confirmRevoked,
							connect: linkLocalMachine({
								runners: agents,
								...probed,
								allowTailnetHttp: tailnetHttpAllowedOrigins.has(origin),
							}),
						});
					},
				});
				remoteFollow = followed;
				return {
					...opened,
					close: async () => {
						if (remoteFollow === followed) remoteFollow = undefined;
						refreshMenu();
						await followed.stop();
						await opened.close();
					},
				};
			})
			.catch((error: unknown) => {
				log.error("desktop.start_failed", { data: choice.data, error });
				desktopDiag.recordAlert(
					"desktop.start_failed",
					error instanceof DatabaseInUseError
						? "database_in_use"
						: "boot_failed",
					{ data: choice.data, error },
				);
				throw error;
			});
	};

	let running!: Awaited<ReturnType<typeof open>>;
	let sessionReady = false;
	// Closing the startup picker can open another window before will-quit.
	app.on("before-quit", () => {
		if (!sessionReady) {
			updater?.stop();
			return app.exit(0);
		}
	});
	app.on("will-quit", (event) => {
		event.preventDefault();
		if (quitting) return;
		quitting = true;
		updater?.stop();
		void running.close().then(
			() => {
				updater?.applyStagedOnExit();
				app.exit(0);
			},
			(error: unknown) => {
				log.error("desktop.stop_failed", { error });
				updater?.applyStagedOnExit();
				app.exit(1);
			},
		);
	});
	const startup = startupChoice(
		remembered,
		process.env,
		existsSync(join(local.dataDir, "pupa.sqlite")),
		existsSync(askAgainFile),
	);
	if (startup.kind === "ask-address") {
		await app.whenReady();
		const origin = await askServerUrl(startup.current, {
			allowTailnetHttp:
				startup.current !== undefined &&
				tailnetHttpAllowedOrigins.has(startup.current),
		});
		startupPerf.mark("choice_resolved");
		if (origin !== undefined) {
			recordConfirmedOrigin(origin);
			keptServerUrl = origin;
		}
		running = await open(
			origin === undefined
				? { data: "this-computer" }
				: { data: "server", serverUrl: origin },
		);
		clearAskAgain();
		saveChoice(running.choice);
	} else if (startup.kind === "ask-mode") {
		await app.whenReady();
		const { askMode } = await import("./ask-mode.ts");
		const mode = await askMode();
		if (mode === "online") {
			startupPerf.mark("choice_resolved");
			keptServerUrl = defaultCloudOrigin;
			running = await open({
				data: "server",
				serverUrl: defaultCloudOrigin,
			});
			clearAskAgain();
			saveChoice(running.choice);
		} else if (mode === "tailnet") {
			const tailnetCurrent =
				keptServerUrl !== undefined && isTailnetServerOrigin(keptServerUrl)
					? keptServerUrl
					: undefined;
			const origin = await askServerUrl(tailnetCurrent, {
				tailnet: true,
				allowTailnetHttp:
					tailnetCurrent !== undefined &&
					tailnetHttpAllowedOrigins.has(tailnetCurrent),
			});
			startupPerf.mark("choice_resolved");
			if (origin !== undefined) {
				recordConfirmedOrigin(origin);
				keptServerUrl = origin;
				running = await open({
					data: "server",
					serverUrl: origin,
				});
				clearAskAgain();
				saveChoice(running.choice);
			} else {
				running = await open({ data: "this-computer" });
				writeFileSync(askAgainFile, "");
			}
		} else if (mode === "offline") {
			startupPerf.mark("choice_resolved");
			running = await open({ data: "this-computer" });
			clearAskAgain();
			saveChoice(running.choice);
		} else {
			startupPerf.mark("choice_resolved");
			running = await open({ data: "this-computer" });
			writeFileSync(askAgainFile, "");
		}
	} else {
		startupPerf.mark("choice_resolved");
		running = await open(startup.choice);
	}
	sessionReady = true;

	const currentOrigin = () => new URL(running.url).origin;
	activeOrigin = currentOrigin;
	desktopDiag.setMode(
		running.choice.data === "server" ? "server" : "this-computer",
	);

	const showMenu = () =>
		Menu.setApplicationMenu(
			buildApplicationMenu({
				current: running.choice.data,
				reconnectNeeded: remoteFollow?.reconnectNeeded() ?? false,
				reconnect: () => {
					remoteFollow?.reconnect();
				},
				choose: (data) => {
					if (data === "server") {
						void useServer(false);
						return;
					}
					void switchTo({ data: "this-computer" });
				},
				changeServer: () => void useServer(true),
				copyDiagnostics: () => void desktopDiag.copyDiagnosticsNow(clipboard),
				...(updater === undefined
					? {}
					: {
							update: {
								state: updater.state(),
								checkForUpdates: () => void checkForUpdatesManually(),
								installUpdate: installUpdateAndRestart,
							},
						}),
			}),
		);
	refreshMenu = () => showMenu();

	// The other data starts first, so a failure leaves the current one open.
	const switchTo = async (choice: OpenChoice) => {
		if (switching || choiceKey(choice) === choiceKey(running.choice)) {
			showMenu();
			return;
		}
		switching = true;
		try {
			const next = await open(choice);
			const previous = running;
			running = next;
			desktopDiag.setMode(
				next.choice.data === "server" ? "server" : "this-computer",
			);
			if (next.choice.data === "server") keptServerUrl = next.choice.serverUrl;
			saveChoice(next.choice);
			log.info("desktop.data_opened", { data: next.choice.data });
			present();
			await previous.close();
		} catch (error) {
			await reportDesktopFailure(desktopDiag, "没能打开这份数据", error);
		} finally {
			switching = false;
			showMenu();
		}
	};

	const useServer = async (replace: boolean) => {
		if (switching || asking) return;
		if (!replace) {
			await switchTo({
				data: "server",
				serverUrl: cloudOrigin(keptServerUrl),
			});
			return;
		}
		const current = cloudOrigin(keptServerUrl);
		asking = true;
		const origin = await askServerUrl(current, {
			allowTailnetHttp: tailnetHttpAllowedOrigins.has(current),
		}).finally(() => {
			asking = false;
		});
		if (origin === undefined) {
			showMenu();
			return;
		}
		recordConfirmedOrigin(origin);
		await switchTo({ data: "server", serverUrl: origin });
	};

	let trackedFirstWindow = false;
	const present = () => {
		const partition = sessionPartition(running.choice);
		const jar = session.fromPartition(partition);
		const existing = BrowserWindow.getAllWindows().find(
			(win) =>
				!win.isDestroyed() && !win.isModal() && win.webContents.session === jar,
		);
		if (existing !== undefined) {
			if (existing.isMinimized()) existing.restore();
			if (show) existing.show();
			existing.focus();
			return existing;
		}
		const perfForWindow = trackedFirstWindow ? undefined : startupPerf;
		trackedFirstWindow = true;
		const opened = openWindow(
			running.url,
			show,
			log,
			currentOrigin,
			partition,
			desktopDiag,
			perfForWindow,
		);
		for (const win of BrowserWindow.getAllWindows()) {
			if (win !== opened && !win.isModal() && !win.isDestroyed()) win.close();
		}
		return opened;
	};

	// Quitting closes the server, which ends runs as cancelled and releases
	// the data. A signal would otherwise end the app at once.
	process.once("SIGINT", () => app.quit());
	process.once("SIGTERM", () => app.quit());
	app.on("second-instance", () => void app.whenReady().then(present));

	void app.whenReady().then(() => {
		startupPerf.mark("app_ready");
		showMenu();
		if (autoCheckEnabled) updater?.startSchedule();
		denyPermissions(session.defaultSession);
		app.on("activate", present);
		present();
	});
};

export const runDesktop = async (options: DesktopOptions) => {
	const startupPerf = createStartupPerf({
		spawnEpochMs: parseSpawnEpoch(process.env.PUPA_BENCH_SPAWN_MS),
	});
	const desktopDiag = createDesktopDiagnostics({
		appVersion: safeAppVersion(),
		isPackaged: app.isPackaged,
		pathEntries: pathEntries(),
		startupPerf,
	});
	startupPerf.mark("entry");
	app.setName(desktopIdentity.productName);
	try {
		desktopDiag.setUserData(app.getPath("userData"));
	} catch {}
	if (!app.commandLine.hasSwitch("js-flags")) {
		// Electron starts the main isolate before it reads renderer switches.
		setFlagsFromString("--optimize-for-size");
		// Reclaim temporary history data sooner when the renderer goes idle after a room switch.
		app.commandLine.appendSwitch(
			"js-flags",
			"--optimize-for-size --memory-reducer-delay-ms=1500 --gc-memory-reducer-start-delay-ms=2000",
		);
	}
	if (!app.requestSingleInstanceLock()) {
		app.quit();
		return;
	}
	startupPerf.mark("single_instance_lock");
	try {
		await startDesktop(options, startupPerf, desktopDiag);
	} catch (error) {
		await reportDesktopFailure(desktopDiag, "Pupa 无法启动", error);
		app.exit(1);
	}
};
