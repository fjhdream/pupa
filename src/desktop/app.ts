import {
	appendFileSync,
	existsSync,
	mkdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { app, BrowserWindow, dialog, Menu, session, shell } from "electron";
import type { MachineProgramsReport } from "../../packages/contract/src/machine-api.ts";
import { namesOfThisComputer, startLocal } from "../local/start.ts";
import { linkLocalMachine } from "../machine/link.ts";
import { createLogger, type Logger } from "../runtime/log.ts";
import type { Runners } from "../runtime/runner.ts";
import type { Isolation } from "../runtime/runners/confine.ts";
import { DatabaseInUseError } from "../server/store.ts";
import { askMode } from "./ask-mode.ts";
import { askServerUrl } from "./ask-server.ts";
import { loadDesktopConfig } from "./config.ts";
import {
	type OpenChoice,
	rememberChoice,
	rememberedChoice,
	startupChoice,
} from "./data-choice.ts";
import { desktopIdentity } from "./identity.ts";
import { classifyLink } from "./links.ts";
import { buildApplicationMenu } from "./menu.ts";
import { openDesktopData, storedChoice } from "./open-data.ts";
import {
	connectRemoteMachine,
	followRemoteSignIn,
	serverSessionInPartition,
} from "./remote-machine.ts";
import {
	cloudOrigin,
	defaultCloudOrigin,
	parseServerUrl,
} from "./server-url.ts";
import { sessionPartition } from "./session-partition.ts";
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

const choiceKey = (choice: OpenChoice) =>
	choice.data === "server" ? `server\t${choice.serverUrl}` : choice.data;

const startDesktop = async ({ runners, probe, show }: DesktopOptions) => {
	// A startup dialog can be the only window. Without this, closing it quits
	// the app before this computer's own window exists.
	app.on("window-all-closed", () => {});
	const userData = app.getPath("userData");
	mkdirSync(join(userData, "logs"), { recursive: true });
	const log = fileLogger(join(userData, "logs", "pupa.log"));
	await loadShellEnvironment(log);
	const local = loadDesktopConfig(process.env, userData);
	const choiceFile = join(userData, "data-choice.json");
	const askAgainFile = join(userData, "ask-again");
	const remembered = rememberedChoice(choiceFile);
	const clearAskAgain = () => {
		try {
			unlinkSync(askAgainFile);
		} catch {}
	};
	const agents = runners(local.isolation);
	const workspaceDir = join(app.getPath("documents"), "Pupa");
	const names = namesOfThisComputer();
	const probed = probe === undefined ? {} : { probe };
	let keptServerUrl = remembered?.serverUrl;
	let switching = false;
	let asking = false;
	let remoteFollow:
		| { reconnectNeeded(): boolean; reconnect(): boolean }
		| undefined;
	let refreshMenu = () => {};

	const noteUnencrypted = (choice: OpenChoice) => {
		if (choice.data !== "server") return;
		const parsed = parseServerUrl(choice.serverUrl);
		if (!parsed.ok || !parsed.unencrypted) return;
		log.warn("desktop.unencrypted_server", {
			serverUrl: parsed.origin,
			hint: "The password, session cookie, and machine token cross the network unencrypted. Use the server's https:// address if it has one.",
		});
	};

	const open = (choice: OpenChoice) => {
		noteUnencrypted(choice);
		return openDesktopData(choice, {
			startLocal: async () => {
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
				return { url: pupa.entryUrl, close: pupa.close };
			},
		})
			.then(async (opened) => {
				if (opened.choice.data !== "server") return opened;
				await app.whenReady();
				const origin = opened.choice.serverUrl;
				const attached = await serverSessionInPartition(
					sessionPartition(opened.choice),
					origin,
				);
				const followed = followRemoteSignIn({
					log,
					readCookie: attached.readCookie,
					watch: attached.watch,
					onChange: () => refreshMenu(),
					start: (cookie, signal, confirmRevoked) =>
						connectRemoteMachine({
							serverUrl: origin,
							cookie,
							machineName: names.machineName,
							workspaceDir,
							bindingDir: join(
								userData,
								"server-machines",
								encodeURIComponent(origin),
							),
							log,
							signal,
							confirmRevoked,
							connect: linkLocalMachine({ runners: agents, ...probed }),
						}),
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
				throw error;
			});
	};

	let running!: Awaited<ReturnType<typeof open>>;
	let sessionReady = false;
	app.on("will-quit", (event) => {
		if (!sessionReady) {
			process.exit(0);
		}
		event.preventDefault();
		void running.close().then(
			() => app.exit(0),
			(error: unknown) => {
				log.error("desktop.stop_failed", { error });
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
		const origin = await askServerUrl(startup.current);
		if (origin !== undefined) keptServerUrl = origin;
		running = await open(
			origin === undefined
				? { data: "this-computer" }
				: { data: "server", serverUrl: origin },
		);
		clearAskAgain();
		rememberChoice(choiceFile, storedChoice(running.choice, keptServerUrl));
	} else if (startup.kind === "ask-mode") {
		await app.whenReady();
		const mode = await askMode();
		if (mode === "online") {
			keptServerUrl = defaultCloudOrigin;
			running = await open({
				data: "server",
				serverUrl: defaultCloudOrigin,
			});
			clearAskAgain();
			rememberChoice(choiceFile, storedChoice(running.choice, keptServerUrl));
		} else if (mode === "offline") {
			running = await open({ data: "this-computer" });
			clearAskAgain();
			rememberChoice(choiceFile, storedChoice(running.choice, keptServerUrl));
		} else {
			running = await open({ data: "this-computer" });
			writeFileSync(askAgainFile, "");
		}
	} else {
		running = await open(startup.choice);
	}
	sessionReady = true;

	const currentOrigin = () => new URL(running.url).origin;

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
			if (next.choice.data === "server") keptServerUrl = next.choice.serverUrl;
			rememberChoice(choiceFile, storedChoice(next.choice, keptServerUrl));
			log.info("desktop.data_opened", { data: next.choice.data });
			present();
			await previous.close();
		} catch (error) {
			dialog.showErrorBox("没能打开这份数据", describeStartFailure(error));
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
		asking = true;
		const origin = await askServerUrl(cloudOrigin(keptServerUrl)).finally(
			() => {
				asking = false;
			},
		);
		if (origin === undefined) {
			showMenu();
			return;
		}
		await switchTo({ data: "server", serverUrl: origin });
	};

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
		const opened = openWindow(running.url, show, log, currentOrigin, partition);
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
		showMenu();
		denyPermissions(session.defaultSession);
		app.on("activate", present);
		present();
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
