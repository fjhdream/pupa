import {
	existsSync,
	mkdirSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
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
import { machineNameOfThisComputer } from "../machine/computer-names.ts";
import type { Logger } from "../runtime/log.ts";
import type { Runners } from "../runtime/runner.ts";
import type { Isolation } from "../runtime/runners/confine.ts";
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
	isAllowedDiagSenderUrl,
} from "./diagnostics.ts";
import { desktopIdentity } from "./identity.ts";
import { t } from "./language.ts";
import {
	createDesktopLanguage,
	type DesktopLanguage,
	preloadScript,
} from "./language-bridge.ts";
import { classifyLink } from "./links.ts";
import { buildApplicationMenu } from "./menu.ts";
import { openDesktopData } from "./open-data.ts";
import {
	cloudOrigin,
	defaultCloudOrigin,
	isTailnetHttpOrigin,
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

const describeStartFailure = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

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
	language: DesktopLanguage,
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
	language.bind(win, (target) =>
		isAllowedDiagSenderUrl(target, currentOrigin()),
	);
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
	choice.data === "tailnet" ? "tailnet" : `server\t${choice.serverUrl}`;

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
		code: "boot_failed",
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
	let refreshMenu = () => {};
	const language = createDesktopLanguage(userData, () => refreshMenu());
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
	const desktopConfig = loadDesktopConfig(process.env, userData);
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
		if (
			choice.data === "server" &&
			isTailnetHttpOrigin(choice.serverUrl) &&
			tailnetHttpAllowedOrigins.has(choice.serverUrl)
		) {
			writeFileSync(
				choiceFile,
				`${JSON.stringify({ ...choice, allowTailnetHttp: true })}\n`,
			);
			return;
		}
		rememberChoice(choiceFile, choice);
	};
	const workspacesRoot = join(app.getPath("documents"), "Pupa", "workspaces");
	const agents = runners(desktopConfig.isolation, workspacesRoot);
	const machineName = machineNameOfThisComputer();
	const probed = probe === undefined ? {} : { probe };
	let keptServerUrl = remembered?.serverUrl;
	let switching = false;
	let asking = false;
	let quitting = false;
	let manualCheckDialog: Promise<void> | undefined;
	let remoteFollow:
		| { reconnectNeeded(): boolean; reconnect(): boolean }
		| undefined;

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
						message: t("已经是最新版本", "Pupa is up to date"),
						detail: t(
							`当前运行的 Pupa v${outcome.currentVersion} 已是最新版本。`,
							`You have the latest version of Pupa (v${outcome.currentVersion}).`,
						),
						buttons: [t("好", "OK")],
					});
					return;
				}
				case "ready": {
					const { response } = await showWindowMessageBox({
						type: "info",
						message: t(
							`Pupa v${outcome.version} 已准备好安装`,
							`Pupa v${outcome.version} is ready to install`,
						),
						detail: t(
							"重启后将替换为新版本。如果现在不重启，退出 Pupa 时也会完成更新。",
							"Restart to install the update now, or it will install the next time you quit Pupa.",
						),
						buttons: [t("立即重启", "Restart now"), t("稍后", "Later")],
						defaultId: 0,
						cancelId: 1,
					});
					if (response === 0 && !quitting) installUpdateAndRestart();
					return;
				}
				case "error": {
					await showWindowMessageBox({
						type: "warning",
						message: t("检查更新失败", "Could not check for updates"),
						detail: outcome.message,
						buttons: [t("好", "OK")],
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
			startupPerf.mark("open_data_start");
		}
		noteUnencrypted(choice);
		const openedData = openDesktopData(choice, {
			allowTailnetHttp:
				choice.data === "server" &&
				tailnetHttpAllowedOrigins.has(choice.serverUrl),
			startTailnet: async () => {
				const { startMeshNode } = await import("../mesh/index.ts");
				const seedPeers = (process.env.PUPA_MESH_PEERS ?? "")
					.split(/[\n,]/)
					.map((item) => item.trim())
					.filter((item) => item !== "");
				const rawMeshPort = process.env.PUPA_MESH_PORT?.trim();
				const parsedMeshPort =
					rawMeshPort !== undefined && rawMeshPort !== ""
						? Number(rawMeshPort)
						: undefined;
				const meshPort =
					parsedMeshPort !== undefined &&
					Number.isInteger(parsedMeshPort) &&
					parsedMeshPort >= 0 &&
					parsedMeshPort <= 65535
						? parsedMeshPort
						: undefined;
				const mesh = await startMeshNode({
					dataDir: join(desktopConfig.dataDir, "tailnet-mesh"),
					workspacesRoot,
					webDir: desktopConfig.webDir,
					runners: agents,
					...probed,
					machineName,
					...(meshPort !== undefined ? { meshPort } : {}),
					...(seedPeers.length > 0 ? { seedPeers } : {}),
					...(process.env.PUPA_MESH_DISABLE_TAILSCALE === "1"
						? { localApi: false as const }
						: {}),
					log,
				});
				if (mesh.uiUrl === undefined) {
					await mesh.close();
					throw new Error(
						t(
							"Tailscale 联机节点的本机界面未能启动。",
							"The local interface for the Tailscale node failed to start.",
						),
					);
				}
				return { url: `${mesh.uiUrl}/`, close: mesh.close };
			},
		});
		return openedData
			.then(async (opened) => {
				if (opened.choice.data !== "server") {
					remoteFollow = undefined;
					return opened;
				}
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
					desktopConfig.webDir,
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
							machineName,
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
				desktopDiag.recordAlert("desktop.start_failed", "boot_failed", {
					data: choice.data,
					error,
				});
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
	refreshMenu = () =>
		Menu.setApplicationMenu(
			buildApplicationMenu({
				language,
				currentMode: running?.choice.data,
				reconnectNeeded: remoteFollow?.reconnectNeeded() ?? false,
				useTailnet: () => void switchTo({ data: "tailnet" }),
				reconnect: () => {
					remoteFollow?.reconnect();
				},
				changeServer: () => void useServer(),
				copyDiagnostics: sessionReady
					? () => void desktopDiag.copyDiagnosticsNow(clipboard)
					: undefined,
				...(!sessionReady || updater === undefined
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

	const startup = startupChoice(
		remembered,
		process.env,
		existsSync(askAgainFile),
	);
	if (startup.kind !== "open") {
		await app.whenReady();
		refreshMenu();
	}
	if (startup.kind === "ask-address") {
		const origin = await askServerUrl(language, startup.current, {
			allowTailnetHttp:
				startup.current !== undefined &&
				tailnetHttpAllowedOrigins.has(startup.current),
		});
		if (origin === undefined) {
			app.quit();
			return;
		}
		startupPerf.mark("choice_resolved");
		recordConfirmedOrigin(origin);
		keptServerUrl = origin;
		running = await open({ data: "server", serverUrl: origin });
		clearAskAgain();
		saveChoice(running.choice);
	} else if (startup.kind === "ask-mode") {
		const { askMode } = await import("./ask-mode.ts");
		const mode = await askMode(language);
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
			startupPerf.mark("choice_resolved");
			running = await open({ data: "tailnet" });
			clearAskAgain();
			saveChoice(running.choice);
		} else {
			app.quit();
			return;
		}
	} else {
		startupPerf.mark("choice_resolved");
		running = await open(startup.choice);
	}
	sessionReady = true;

	const currentOrigin = () => new URL(running.url).origin;
	activeOrigin = currentOrigin;

	// The other server starts first, so a failure leaves the current one open.
	const switchTo = async (choice: OpenChoice) => {
		if (switching || choiceKey(choice) === choiceKey(running.choice)) {
			refreshMenu();
			return;
		}
		switching = true;
		try {
			const next = await open(choice);
			const previous = running;
			running = next;
			if (next.choice.data === "server") keptServerUrl = next.choice.serverUrl;
			saveChoice(next.choice);
			log.info("desktop.data_opened", { data: next.choice.data });
			present();
			await previous.close();
		} catch (error) {
			await reportDesktopFailure(
				desktopDiag,
				t("没能打开这份数据", "Could not open this data"),
				error,
			);
		} finally {
			switching = false;
			refreshMenu();
		}
	};

	const useServer = async () => {
		if (switching || asking) return;
		const current = cloudOrigin(keptServerUrl);
		asking = true;
		const origin = await askServerUrl(language, current, {
			allowTailnetHttp: tailnetHttpAllowedOrigins.has(current),
		}).finally(() => {
			asking = false;
		});
		if (origin === undefined) {
			refreshMenu();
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
			language,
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
		refreshMenu();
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
		await reportDesktopFailure(
			desktopDiag,
			t("Pupa 无法启动", "Pupa could not start"),
			error,
		);
		app.exit(1);
	}
};
