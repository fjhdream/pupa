import { mkdirSync } from "node:fs";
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
} from "electron";
import type { MachineProgramsReport } from "../../packages/contract/src/machine-api.ts";
import { type AppLauncher, residentFiles } from "../machine/resident.ts";
import type { Logger } from "../runtime/log.ts";
import { createRotatingFileLogger } from "../runtime/rotating-log.ts";
import type { Runners } from "../runtime/runner.ts";
import type { Isolation } from "../runtime/runners/confine.ts";
import {
	readLoginShellEnvironment,
	startedFromShell,
} from "../runtime/shell-env.ts";
import { askServerUrl } from "./ask-server.ts";
import { finishBeforeExit } from "./before-exit.ts";
import { installBundledUi } from "./bundled-ui.ts";
import { loadDesktopConfig, saveServerAddress } from "./config.ts";
import {
	createDesktopDiagnostics,
	type DesktopDiagnostics,
} from "./diagnostics.ts";
import { desktopIdentity } from "./identity.ts";
import { t } from "./language.ts";
import { createDesktopLanguage } from "./language-bridge.ts";
import { buildApplicationMenu } from "./menu.ts";
import { thisAppLauncher } from "./resident-machine.ts";
import { type ServerOrigin, unencryptedWarning } from "./server-url.ts";
import { sessionPartition } from "./session-partition.ts";
import {
	createStartupPerf,
	parseSpawnEpoch,
	type StartupPerf,
} from "./startup-perf.ts";
import { systemFetch } from "./system-fetch.ts";
import { connectThisComputer } from "./this-computer.ts";
import { createUpdateMenu } from "./update-menu.ts";
import { createDesktopUpdater, type DesktopUpdaterOptions } from "./updater.ts";
import { denyPermissions, openWindow, showWindowMessageBox } from "./window.ts";

function safeAppVersion() {
	try {
		return app.getVersion();
	} catch {
		return "0.0.0";
	}
}

function pathEntries() {
	return (process.env.PATH ?? "").split(":").filter(Boolean).length;
}

async function loadShellEnvironment(
	log: Logger,
): Promise<"inherited" | "probed" | "failed"> {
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
}

function describeStartFailure(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}

export interface DesktopOptions {
	runners: (isolation: Isolation, workspacesRoot: string) => Runners;
	probe?: (signal: AbortSignal) => Promise<MachineProgramsReport["programs"]>;
	show: boolean;
	/** `false` turns updates off. */
	update?:
		| Partial<
				Pick<
					DesktopUpdaterOptions,
					"currentVersion" | "bundlePath" | "initialDelayMs"
				>
		  >
		| false;
	resident?: AppLauncher;
}

function reportDesktopFailure(
	desktopDiag: DesktopDiagnostics,
	title: string,
	error: unknown,
) {
	return desktopDiag.reportBootFailure({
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
}

function recordCrashes(log: Logger, desktopDiag: DesktopDiagnostics) {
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
		} catch {
			// The app still has to exit.
		}
		try {
			desktopDiag.recordUncaughtException(error);
		} catch {
			// The app still has to exit.
		}
		app.exit(1);
	});
}

async function startDesktop(
	{
		runners,
		probe,
		show,
		update = {},
		resident = thisAppLauncher({
			isPackaged: app.isPackaged,
			version: app.getVersion(),
		}),
	}: DesktopOptions,
	startupPerf: StartupPerf,
	desktopDiag: DesktopDiagnostics,
) {
	// On macOS, closing the last window leaves the runner and menu available.
	app.on("window-all-closed", () => {});
	const userData = app.getPath("userData");
	let refreshMenu: () => void = () => {};
	const language = createDesktopLanguage(userData, () => refreshMenu());
	const logPath = join(userData, "logs", "pupa.log");
	desktopDiag.setUserData(userData);
	desktopDiag.setLogPath(logPath);
	mkdirSync(join(userData, "logs"), { recursive: true });
	const log = createRotatingFileLogger(logPath);
	recordCrashes(log, desktopDiag);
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
	startupPerf.mark("config_loaded");
	await app.whenReady();
	startupPerf.mark("app_ready");
	denyPermissions(session.defaultSession);
	const initial = desktopConfig.server.ok
		? desktopConfig.server
		: await askServerUrl(language, desktopConfig.server);
	if (!initial) {
		app.quit();
		return;
	}
	const workspacesRoot = join(app.getPath("documents"), "Pupa", "workspaces");
	const agents = runners(desktopConfig.isolation, workspacesRoot);
	let changingServer = false;
	let quitting = false;

	const updater =
		update === false
			? undefined
			: createDesktopUpdater({
					currentVersion: app.getVersion(),
					...update,
					isPackaged: app.isPackaged,
					fetch: systemFetch,
					downloadDir: join(userData, "updates"),
					log,
					onChange: () => refreshMenu(),
				});
	const updateMenu =
		updater === undefined
			? undefined
			: createUpdateMenu(updater, () => quitting);

	async function openServer(
		server: ServerOrigin,
		previous?: ReturnType<typeof connectThisComputer>,
	) {
		const { origin } = server;
		if (server.unencrypted) {
			log.warn("desktop.unencrypted_server", {
				serverUrl: origin,
				hint: t(...unencryptedWarning),
			});
		}
		const jar = session.fromPartition(sessionPartition(origin));
		await installBundledUi(jar, origin, desktopConfig.webDir);
		if (previous || !desktopConfig.server.ok) {
			saveServerAddress(userData, origin);
		}
		await previous?.stopAndLeave();
		desktopDiag.setMachineLogPath(residentFiles(origin).log);
		const machine = connectThisComputer({
			origin,
			jar,
			userData,
			workspacesRoot,
			resident,
			runners: agents,
			probe,
			log,
			onChange: () => refreshMenu(),
		});
		return { server, jar, machine };
	}

	let running = await openServer(initial);
	desktopDiag.registerDesktopDiagIpc(
		ipcMain,
		clipboard,
		() => running.server.origin,
	);
	app.on("will-quit", (event) => {
		event.preventDefault();
		if (quitting) return;
		quitting = true;
		void finishBeforeExit({
			stopMachine: running.machine.stop,
			updater,
			log,
		}).then((exitCode) => app.exit(exitCode));
	});
	refreshMenu = () =>
		Menu.setApplicationMenu(
			buildApplicationMenu({
				language,
				reconnectNeeded: running.machine.reconnectNeeded(),
				reconnect: running.machine.reconnect,
				changeServer: () => void changeServer(),
				update: updateMenu?.(),
			}),
		);

	async function changeServer() {
		if (changingServer || quitting) return;
		changingServer = true;
		try {
			const server = await askServerUrl(language, running.server);
			if (!server || server.origin === running.server.origin || quitting) {
				return;
			}
			running = await openServer(server, running.machine);
			if (!quitting) present();
		} catch (error) {
			await reportDesktopFailure(
				desktopDiag,
				t("无法更改服务地址", "Couldn’t change server"),
				error,
			);
		} finally {
			changingServer = false;
			refreshMenu();
		}
	}

	let firstWindowPerf: StartupPerf | undefined = startupPerf;
	function present() {
		const { jar, server } = running;
		const existing = BrowserWindow.getAllWindows().find(
			(win) =>
				!win.isDestroyed() && !win.isModal() && win.webContents.session === jar,
		);
		if (existing !== undefined) {
			if (existing.isMinimized()) existing.restore();
			if (show) existing.show();
			existing.focus();
			return;
		}
		const opened = openWindow({
			origin: server.origin,
			jar,
			show,
			language,
			desktopDiag,
			startupPerf: firstWindowPerf,
			log,
		});
		firstWindowPerf = undefined;
		for (const win of BrowserWindow.getAllWindows()) {
			if (win !== opened && !win.isModal() && !win.isDestroyed()) win.close();
		}
	}

	process.once("SIGINT", () => app.quit());
	process.once("SIGTERM", () => app.quit());
	app.on("second-instance", present);
	refreshMenu();
	// A copy that runs from the sources has nothing to replace.
	if (app.isPackaged || (update !== false && update.bundlePath !== undefined)) {
		updater?.startSchedule();
	}
	app.on("activate", present);
	present();
}

export async function runDesktop(options: DesktopOptions) {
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
	} catch {
		// A crash report then has no folder to go to.
	}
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
			t("Pupa 无法启动", "Pupa couldn’t start"),
			error,
		);
		app.exit(1);
	}
}
