import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { app, BrowserWindow, dialog, Menu, session, shell } from "electron";
import type { MachineProgramsReport } from "../../packages/contract/src/machine-api.ts";
import { LocalDataInUseError } from "../local/database.ts";
import { namesOfThisComputer, startLocal } from "../local/start.ts";
import { createLogger, type Logger } from "../runtime/log.ts";
import type { Runners } from "../runtime/runner.ts";
import type { Isolation } from "../runtime/runners/confine.ts";
import { loadDesktopConfig } from "./config.ts";
import { desktopIdentity } from "./identity.ts";
import { classifyLink } from "./links.ts";
import { buildApplicationMenu } from "./menu.ts";
import { readLoginShellEnvironment, startedFromShell } from "./shell-env.ts";

const fileLogger = (path: string): Logger =>
	createLogger((line) => {
		process.stderr.write(`${line}\n`);
		try {
			appendFileSync(path, `${line}\n`);
		} catch {}
	});

const pathEntries = () =>
	(process.env.PATH ?? "").split(":").filter(Boolean).length;

const loadShellEnvironment = async (log: Logger) => {
	if (startedFromShell(process.env)) {
		log.info("desktop.shell_env_inherited", { pathEntries: pathEntries() });
		return;
	}
	const result = await readLoginShellEnvironment();
	if (!result.ok) {
		log.error("desktop.shell_env_failed", { reason: result.reason });
		return;
	}
	Object.assign(process.env, result.env);
	log.info("desktop.shell_env_loaded", {
		variables: Object.keys(result.env).length,
		pathEntries: pathEntries(),
	});
};

const describeStartFailure = (error: unknown) => {
	if (error instanceof LocalDataInUseError) {
		return `另一个 Pupa 正在使用数据目录 ${error.dataDir}。先退出它，再打开这个应用。同一个数据目录同一时间只能有一个 Pupa 打开。`;
	}
	return error instanceof Error ? error.message : String(error);
};

const openWindow = (url: string, show: boolean, log: Logger) => {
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
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
		},
	});
	const { origin } = new URL(url);
	const follow = (target: string) => {
		const action = classifyLink(target, origin);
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
	if (show) win.once("ready-to-show", () => win.show());
	void win.loadURL(url);
	return win;
};

type DesktopOptions = {
	// Run agents on this computer, for the server and for its machine.
	runners: (isolation: Isolation) => Runners;
	probe?: (signal: AbortSignal) => Promise<MachineProgramsReport["programs"]>;
	show: boolean;
};

const startDesktop = async ({ runners, probe, show }: DesktopOptions) => {
	const userData = app.getPath("userData");
	mkdirSync(join(userData, "logs"), { recursive: true });
	const log = fileLogger(join(userData, "logs", "pupa.log"));
	await loadShellEnvironment(log);
	const { isolation, webDir, dataDir, port } = loadDesktopConfig(
		process.env,
		userData,
	);
	const pupa = await startLocal({
		dataDir,
		webDir,
		port,
		runners: runners(isolation),
		...(probe === undefined ? {} : { probe }),
		workspaceDir: join(app.getPath("documents"), "Pupa"),
		...namesOfThisComputer(),
		log,
	}).catch((error: unknown) => {
		log.error("desktop.start_failed", { dataDir, error });
		throw error;
	});

	const focusWindow = () => {
		const [existing] = BrowserWindow.getAllWindows();
		if (existing === undefined) return openWindow(pupa.entryUrl, show, log);
		if (existing.isMinimized()) existing.restore();
		if (show) existing.show();
		existing.focus();
		return existing;
	};

	app.on("will-quit", (event) => {
		event.preventDefault();
		void pupa.close().then(
			() => app.exit(0),
			(error: unknown) => {
				log.error("desktop.stop_failed", { error });
				app.exit(1);
			},
		);
	});
	app.on("window-all-closed", () => {});
	// Quitting closes the server, then the database it runs. A signal would
	// otherwise end the app at once and leave that database running.
	process.once("SIGINT", () => app.quit());
	process.once("SIGTERM", () => app.quit());
	app.on("second-instance", () => void app.whenReady().then(focusWindow));

	void app.whenReady().then(() => {
		Menu.setApplicationMenu(buildApplicationMenu());
		session.defaultSession.setPermissionRequestHandler(
			(_contents, _permission, callback) => callback(false),
		);
		session.defaultSession.setPermissionCheckHandler(() => false);
		app.on("activate", focusWindow);
		focusWindow();
	});
};

export const runDesktop = async (options: DesktopOptions) => {
	app.setName(desktopIdentity.productName);
	if (!app.requestSingleInstanceLock()) {
		app.quit();
		return;
	}
	try {
		await startDesktop(options);
	} catch (error) {
		dialog.showErrorBox("Pupa 无法启动", describeStartFailure(error));
		app.exit(1);
	}
};
