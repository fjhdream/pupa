import { BrowserWindow, dialog, shell } from "electron";
import type { Logger } from "../runtime/log.ts";
import {
	type DesktopDiagnostics,
	isAllowedDiagSenderUrl,
} from "./diagnostics.ts";
import { type DesktopLanguage, preloadScript } from "./language-bridge.ts";
import { classifyLink } from "./links.ts";
import type { StartupPerf } from "./startup-perf.ts";
import { traceStartup } from "./startup-trace.ts";

export function denyPermissions(target: Electron.Session) {
	target.setPermissionRequestHandler((_contents, _permission, callback) => {
		callback(false);
	});
	target.setPermissionCheckHandler(() => false);
}

export function showWindowMessageBox(options: Electron.MessageBoxOptions) {
	const parent =
		BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
	return parent !== undefined && !parent.isDestroyed()
		? dialog.showMessageBox(parent, options)
		: dialog.showMessageBox(options);
}

export function openWindow({
	origin,
	jar,
	show,
	language,
	desktopDiag,
	startupPerf,
	log,
}: {
	origin: string;
	jar: Electron.Session;
	show: boolean;
	language: DesktopLanguage;
	desktopDiag: DesktopDiagnostics;
	startupPerf?: StartupPerf;
	log: Logger;
}) {
	denyPermissions(jar);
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
			session: jar,
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			preload: preloadScript,
		},
	});
	language.bind(win, (target) => isAllowedDiagSenderUrl(target, origin));
	startupPerf?.mark("window_created");
	function follow(target: string) {
		const action = classifyLink(target, origin);
		if (action === "open-in-browser") {
			shell.openExternal(target).catch((error: unknown) => {
				log.error("desktop.open_link_failed", { error });
			});
		}
		return action;
	}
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
		(_event, errorCode, errorDescription, url, isMainFrame) => {
			if (errorCode === -3) return;
			const info = {
				errorCode,
				errorDescription,
				validatedURL: url,
				isMainFrame,
			};
			log.error("desktop.did_fail_load", info);
			desktopDiag.recordAlert("desktop.did_fail_load", "did_fail_load", info);
		},
	);
	if (startupPerf !== undefined) traceStartup(win, startupPerf, log);
	if (show) win.once("ready-to-show", () => win.show());
	startupPerf?.mark("load_url_start");
	void win.loadURL(`${origin}/`);
	return win;
}
