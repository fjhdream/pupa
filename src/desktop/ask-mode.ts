import { BrowserWindow } from "electron";
import { type DesktopLanguage, preloadScript } from "./language-bridge.ts";
import {
	languagePicker,
	languageScript,
	pickerStyle,
} from "./language-picker.ts";

export type DesktopModeChoice = "online" | "tailnet";

const tile = (
	id: DesktopModeChoice,
	icon: string,
) => `<button id="${id}" type="button">
${icon}
<span></span>
</button>`;

const cloud = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.8 12.2h6.3a2.4 2.4 0 0 0 .3-4.78 3.1 3.1 0 0 0-5.9-.55 2.2 2.2 0 0 0-.7 5.33z"/></svg>`;

const mesh = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="3.2" r="1.7"/><circle cx="3.2" cy="12" r="1.7"/><circle cx="12.8" cy="12" r="1.7"/><path d="M7.2 4.7 4 10.5M8.8 4.7 12 10.5M4.9 12h6.2"/></svg>`;

const page = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pupa</title>
<style>
:root {
  color-scheme: light;
  --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif;
  --paper: #fffefa;
  --ink: #23231f;
  --accent: #c63b19;
  --line: #8a877c;
  --wash: #f7e7db;
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --paper: #1d1c19;
    --ink: #f5f2e8;
    --accent: #ff9875;
    --line: #858175;
    --wash: #47291f;
  }
}
body {
  position: relative;
  margin: 0;
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 20px 0;
  box-sizing: border-box;
  background: var(--paper);
  color: var(--ink);
  font: 15px var(--font-sans);
}
.language { position: absolute; right: 24px; top: 10px; }
.logo { width: 44px; height: 44px; color: var(--ink); margin-bottom: 28px; flex-shrink: 0; }
.choices {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  width: 100%;
  max-width: 580px;
  padding: 0 28px;
  box-sizing: border-box;
}
button {
  flex: 1 1 140px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  height: 148px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--paper);
  color: var(--ink);
  font: inherit;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 0.15s ease, border-color 0.15s ease;
}
button svg { width: 28px; height: 28px; flex-shrink: 0; }
button:hover { background: var(--wash); border-color: var(--accent); }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
@media (max-width: 480px) {
  body { padding-top: 64px; }
}
@media (max-width: 420px) {
  .choices { padding: 0 18px; gap: 12px; }
  button { height: 104px; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition: none !important; animation: none !important; }
}
${pickerStyle}
</style>
</head>
<body>
${languagePicker}
<svg class="logo" viewBox="-10 -2 80 80" fill="currentColor" fill-rule="evenodd" role="img" aria-label="Pupa">
	<path d="M0 6Q8 4.5 15.5 0V7.5C19.5 2.5 25 0 31.5 0C45.5 0 55 11 55 27C55 44 44.5 56 29 56C23.5 56 19 54.5 15.5 51.5V56C15.5 67 9 73.5 0 75ZM27.5 11C19.5 11 14 16.5 14 24C14 31 19 36 25.5 36.5C24 40.5 20.5 43.5 15.5 46.5C30.5 46.5 41 38 41 25.5C41 17 35.5 11 27.5 11Z" />
</svg>
<div class="choices">
${tile("online", cloud)}
${tile("tailnet", mesh)}
</div>
<script>
function localize() {
  document.querySelector("#online span").textContent = t("连接默认服务", "Connect to default server");
  document.querySelector("#tailnet span").textContent = t("Tailscale 联机", "Connect via Tailscale");
}
${languageScript}
const send = (mode) => console.log("pupa-mode\\t" + mode);
document.getElementById("online").addEventListener("click", () => send("online"));
document.getElementById("tailnet").addEventListener("click", () => send("tailnet"));
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") send("cancel");
});
</script>
</body>
</html>`;

const messagePrefix = "pupa-mode\t";

export const askMode = (
	language: DesktopLanguage,
): Promise<DesktopModeChoice | undefined> =>
	new Promise((resolve) => {
		const parent =
			BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
		const win = new BrowserWindow({
			width: 580,
			height: 320,
			...(parent === undefined ? {} : { parent, modal: true }),
			show: false,
			resizable: false,
			minimizable: false,
			maximizable: false,
			fullscreenable: false,
			autoHideMenuBar: true,
			title: "Pupa",
			webPreferences: {
				sandbox: true,
				contextIsolation: true,
				nodeIntegration: false,
				preload: preloadScript,
			},
		});
		let settled = false;
		const finish = (mode: DesktopModeChoice | undefined) => {
			if (settled) return;
			settled = true;
			resolve(mode);
			if (!win.isDestroyed()) win.close();
		};
		win.on("closed", () => finish(undefined));
		win.webContents.on("console-message", (details, _level, message) => {
			const text = `${message || details.message || ""}`.trim();
			if (!text.startsWith(messagePrefix)) return;
			const mode = text.slice(messagePrefix.length);
			if (mode === "cancel") {
				finish(undefined);
				return;
			}
			if (mode === "online" || mode === "tailnet") {
				finish(mode);
			}
		});
		win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		win.webContents.on("will-navigate", (event) => {
			event.preventDefault();
		});
		const url = `data:text/html;charset=utf-8,${encodeURIComponent(page)}`;
		language.bind(win, (target) => target === url);
		void win.loadURL(url);
		win.once("ready-to-show", () => win.show());
	});
