import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { app, BrowserWindow, dialog, Menu, session, shell } from "electron";
import type { MachineProgramsReport } from "../../packages/contract/src/machine-api.ts";
import { namesOfThisComputer, startLocal } from "../local/start.ts";
import { linkLocalMachine } from "../machine/link.ts";
import { createLogger, type Logger } from "../runtime/log.ts";
import type { Runners } from "../runtime/runner.ts";
import type { Isolation } from "../runtime/runners/confine.ts";
import { startServer } from "../server/start.ts";
import { DatabaseInUseError } from "../server/store.ts";
import { loadDesktopConfig } from "./config.ts";
import {
	type DataChoice,
	dataToOpen,
	rememberChoice,
	rememberedChoice,
} from "./data-choice.ts";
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
	if (error instanceof DatabaseInUseError) {
		return `另一个 Pupa 正在使用 ${error.database}。先退出它，再打开这个应用。同一份数据同一时间只能有一个 Pupa 打开。`;
	}
	return error instanceof Error ? error.message : String(error);
};

const openWindow = (
	url: string,
	show: boolean,
	log: Logger,
	// The data on show can change, and with it the server's origin.
	currentOrigin: () => string,
) => {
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

type Running = { data: DataChoice; url: string; close(): Promise<void> };

const startDesktop = async ({ runners, probe, show }: DesktopOptions) => {
	const userData = app.getPath("userData");
	mkdirSync(join(userData, "logs"), { recursive: true });
	const log = fileLogger(join(userData, "logs", "pupa.log"));
	await loadShellEnvironment(log);
	const { local, database } = loadDesktopConfig(process.env, userData);
	if (!database.available) {
		log.info("desktop.database_unavailable", { reason: database.reason });
	}
	const choiceFile = join(userData, "data-choice.json");
	const agents = runners(local.isolation);
	const workspaceDir = join(app.getPath("documents"), "Pupa");
	const names = namesOfThisComputer();
	const probed = probe === undefined ? {} : { probe };

	// How each kind of data opens. The existing database opens as a shared
	// server on this computer that connects this computer for whoever signs in.
	const starts: { [Data in DataChoice]: (() => Promise<Running>) | undefined } =
		{
			"this-computer": async () => {
				const pupa = await startLocal({
					dataDir: local.dataDir,
					webDir: local.webDir,
					port: local.port,
					runners: agents,
					...probed,
					workspaceDir,
					...names,
					log,
				});
				return {
					data: "this-computer",
					url: pupa.entryUrl,
					close: pupa.close,
				};
			},
			database: database.available
				? async () => {
						const { config } = database;
						const server = await startServer({
							dataDir: config.dataDir,
							port: config.port,
							web: { root: config.webDir },
							runners: agents,
							log,
							mode: {
								...config.mode,
								computer: {
									bindingDir: join(userData, "desktop-machines"),
									workspaceDir,
									machineName: names.machineName,
									connect: linkLocalMachine({ runners: agents, ...probed }),
								},
							},
						});
						return { data: "database", url: server.url, close: server.close };
					}
				: undefined,
		};

	const open = async (data: DataChoice) => {
		const start = starts[data];
		if (start === undefined) throw new Error(`No ${data} to open.`);
		return start().catch((error: unknown) => {
			log.error("desktop.start_failed", { data, error });
			throw error;
		});
	};

	let running = await open(
		dataToOpen(rememberedChoice(choiceFile), database.available),
	);
	let switching = false;

	const currentOrigin = () => new URL(running.url).origin;

	const showMenu = () =>
		Menu.setApplicationMenu(
			buildApplicationMenu({
				current: running.data,
				databaseAvailable: database.available,
				choose: (data) => void switchTo(data),
			}),
		);

	// The other data starts first, so a failure leaves the current one open.
	const switchTo = async (data: DataChoice) => {
		if (switching || data === running.data) {
			showMenu();
			return;
		}
		switching = true;
		try {
			const next = await open(data);
			const previous = running;
			running = next;
			rememberChoice(choiceFile, data);
			log.info("desktop.data_opened", { data });
			for (const win of BrowserWindow.getAllWindows()) {
				void win.loadURL(next.url);
			}
			await previous.close();
		} catch (error) {
			dialog.showErrorBox("没能打开这份数据", describeStartFailure(error));
		} finally {
			switching = false;
			showMenu();
		}
	};

	const focusWindow = () => {
		const [existing] = BrowserWindow.getAllWindows();
		if (existing === undefined) {
			return openWindow(running.url, show, log, currentOrigin);
		}
		if (existing.isMinimized()) existing.restore();
		if (show) existing.show();
		existing.focus();
		return existing;
	};

	app.on("will-quit", (event) => {
		event.preventDefault();
		void running.close().then(
			() => app.exit(0),
			(error: unknown) => {
				log.error("desktop.stop_failed", { error });
				app.exit(1);
			},
		);
	});
	app.on("window-all-closed", () => {});
	// Quitting closes the server, which ends runs as cancelled and releases
	// the data. A signal would otherwise end the app at once.
	process.once("SIGINT", () => app.quit());
	process.once("SIGTERM", () => app.quit());
	app.on("second-instance", () => void app.whenReady().then(focusWindow));

	void app.whenReady().then(() => {
		showMenu();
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
