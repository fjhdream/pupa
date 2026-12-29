import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog } from "electron";
import {
	type LanguageChoice,
	parseLanguageChoice,
	resolveLocale,
} from "../../packages/contract/src/language.ts";
import { desktopLocale, setDesktopLocale, t } from "./language.ts";

export const preloadScript = fileURLToPath(
	new URL("./preload.cjs", import.meta.url),
);

function readChoice(file: string): LanguageChoice {
	try {
		return parseLanguageChoice(readFileSync(file, "utf8").trim());
	} catch {
		return "system";
	}
}

export function createDesktopLanguage(
	userData: string,
	refreshMenu: () => void,
) {
	const file = join(userData, "language");
	let languages = app.getPreferredSystemLanguages();
	let choice = readChoice(file);
	setDesktopLocale(resolveLocale(choice, languages));

	function saveChoice() {
		try {
			writeFileSync(file, choice);
		} catch {
			dialog.showErrorBox(
				t("语言偏好未保存", "Language not saved"),
				t("请检查应用数据目录权限。", "Check access to the app data folder."),
			);
		}
	}

	function set(next: LanguageChoice) {
		const changed = next !== choice;
		languages = app.getPreferredSystemLanguages();
		const locale = resolveLocale(next, languages);
		if (!changed && locale === desktopLocale()) return;
		choice = next;
		setDesktopLocale(locale);
		if (changed) saveChoice();
		refreshMenu();
		for (const win of BrowserWindow.getAllWindows()) {
			win.webContents.send("pupa:language-changed", choice, locale);
		}
	}

	function refreshSystemLanguage() {
		if (choice === "system") set("system");
	}
	app.on("did-become-active", refreshSystemLanguage);
	app.on("activate", refreshSystemLanguage);

	function bind(win: BrowserWindow, trusted: (url: string) => boolean) {
		const contents = win.webContents;
		function allowed(event: Electron.IpcMainEvent) {
			const frame = event.senderFrame;
			return frame === contents.mainFrame && trusted(frame.url);
		}
		contents.ipc.on("pupa:language-get", (event) => {
			event.returnValue = allowed(event)
				? { choice, languages, locale: desktopLocale() }
				: null;
		});
		contents.ipc.on("pupa:language-set", (event, value: unknown) => {
			if (!allowed(event)) return;
			const next = parseLanguageChoice(value);
			if (value === next) set(next);
		});
	}

	return {
		get choice() {
			return choice;
		},
		set,
		bind,
	};
}

export type DesktopLanguage = ReturnType<typeof createDesktopLanguage>;
