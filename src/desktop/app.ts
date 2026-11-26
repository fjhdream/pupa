import { appendFileSync, chmodSync, mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import {
	app,
	BrowserWindow,
	dialog,
	Menu,
	nativeTheme,
	session,
	shell,
} from "electron";
import { z } from "zod";
import { createLogger, type Logger } from "../server/log.ts";
import { createClaudeCodeRunner } from "../server/runners/claude-code.ts";
import { createCodexRunner } from "../server/runners/codex.ts";
import type { Isolation } from "../server/runners/confine.ts";
import { createCursorRunner } from "../server/runners/cursor.ts";
import type { Runners } from "../server/runs.ts";
import { startServer } from "../server/start.ts";
import { DatabaseInUseError } from "../server/store.ts";
import { loadDesktopConfig } from "./config.ts";
import { desktopIdentity } from "./identity.ts";
import { classifyLink } from "./links.ts";
import { buildApplicationMenu } from "./menu.ts";
import { readLoginShellEnvironment, startedFromShell } from "./shell-env.ts";

const readPageBackground = `new Promise((resolve) =>
	requestAnimationFrame(() =>
		resolve(getComputedStyle(document.documentElement).getPropertyValue("--bg").trim()),
	),
)`;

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
		return `另一个 Pupa 正在使用数据库 ${error.database}。先退出它。房间、运行调度和机器连接都在这个进程的内存里，所以同一份数据库同一时间只能有一个进程打开。`;
	}
	return error instanceof Error ? error.message : String(error);
};

const matchBackground = async (win: BrowserWindow) => {
	if (win.isDestroyed()) return;
	const color = z
		.string()
		.min(1)
		.safeParse(
			await win.webContents
				.executeJavaScript(readPageBackground)
				.catch(() => null),
		);
	if (color.success && !win.isDestroyed()) win.setBackgroundColor(color.data);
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
	win.webContents.on("did-finish-load", () => void matchBackground(win));
	if (show) win.once("ready-to-show", () => win.show());
	void win.loadURL(url);
	return win;
};

type DesktopOptions = {
	runners: (isolation: Isolation) => Runners;
	show: boolean;
};

const startDesktop = async ({ runners, show }: DesktopOptions) => {
	const userData = app.getPath("userData");
	mkdirSync(join(userData, "logs"), { recursive: true });
	const log = fileLogger(join(userData, "logs", "pupa.log"));
	await loadShellEnvironment(log);
	const { isolation, ...config } = loadDesktopConfig(process.env, userData);
	const bindingDir = join(userData, "desktop-machines");
	const workspaceDir = join(app.getPath("documents"), "Pupa");
	mkdirSync(bindingDir, { recursive: true });
	chmodSync(bindingDir, 0o700);
	mkdirSync(workspaceDir, { recursive: true });
	const machineName = hostname().trim().slice(0, 60);
	const server = await startServer({
		...config,
		runners: runners(isolation),
		log,
		localComputer: {
			bindingDir,
			workspaceDir,
			machineName: machineName === "" ? "这台电脑" : machineName,
			runners: {
				"claude-code": createClaudeCodeRunner(isolation),
				codex: createCodexRunner(),
				cursor: createCursorRunner(),
			},
		},
	}).catch((error: unknown) => {
		log.error("desktop.start_failed", { dataDir: config.dataDir, error });
		throw error;
	});

	const focusWindow = () => {
		const [existing] = BrowserWindow.getAllWindows();
		if (existing === undefined) return openWindow(server.url, show, log);
		if (existing.isMinimized()) existing.restore();
		if (show) existing.show();
		existing.focus();
		return existing;
	};

	app.on("will-quit", (event) => {
		event.preventDefault();
		void server.close().then(
			() => app.exit(0),
			(error: unknown) => {
				log.error("desktop.stop_failed", { error });
				app.exit(1);
			},
		);
	});
	app.on("window-all-closed", () => {});
	app.on("second-instance", () => void app.whenReady().then(focusWindow));

	void app.whenReady().then(() => {
		Menu.setApplicationMenu(buildApplicationMenu());
		session.defaultSession.setPermissionRequestHandler(
			(_contents, _permission, callback) => callback(false),
		);
		session.defaultSession.setPermissionCheckHandler(() => false);
		nativeTheme.on("updated", () => {
			for (const win of BrowserWindow.getAllWindows()) {
				void matchBackground(win);
			}
		});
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
