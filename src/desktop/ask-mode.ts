import { BrowserWindow } from "electron";

export type DesktopModeChoice = "offline" | "online" | "tailnet";

const tile = (
	id: DesktopModeChoice,
	label: string,
	icon: string,
) => `<button id="${id}" type="button">
${icon}
<span>${label}</span>
</button>`;

const laptop = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.75" y="3" width="10.5" height="7.5" rx="1.25"/><path d="M1.25 13h13.5"/></svg>`;

const cloud = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.8 12.2h6.3a2.4 2.4 0 0 0 .3-4.78 3.1 3.1 0 0 0-5.9-.55 2.2 2.2 0 0 0-.7 5.33z"/></svg>`;

const mesh = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="3.2" r="1.7"/><circle cx="3.2" cy="12" r="1.7"/><circle cx="12.8" cy="12" r="1.7"/><path d="M7.2 4.7 4 10.5M8.8 4.7 12 10.5M4.9 12h6.2"/></svg>`;

const page = `<!doctype html>
<html lang="zh-CN">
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
  --line: #d8d4c8;
  --wash: #f7e7db;
  --shadow: 0 1px 2px rgb(0 0 0 / 4%);
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --paper: #1d1c19;
    --ink: #f5f2e8;
    --accent: #ff9875;
    --line: #535047;
    --wash: #47291f;
    --shadow: 0 1px 2px rgb(0 0 0 / 30%);
  }
}
body {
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
  box-shadow: var(--shadow);
  transition: background-color 0.15s ease, border-color 0.15s ease;
}
button svg { width: 28px; height: 28px; color: var(--accent); flex-shrink: 0; }
button:hover { background: var(--wash); border-color: var(--accent); }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
@media (max-width: 420px) {
  .choices { padding: 0 18px; gap: 12px; }
  button { height: 104px; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition: none !important; animation: none !important; }
}
</style>
</head>
<body>
<svg class="logo" viewBox="-10 -2 80 80" fill="currentColor" fill-rule="evenodd" role="img" aria-label="Pupa">
	<path d="M0 5 13 1v8C17 3 23 0 31 0c14 0 24 11 24 27C55 44 44 56 28 56c-6 0-11-2-15-5v20L0 75Zm13 29c0 7 6 12 13 12 10 0 15-8 15-18 0-11-5-17-14-17-8 0-14 7-14 16Z" />
</svg>
<div class="choices">
${tile("offline", "本地", laptop)}
${tile("online", "联网", cloud)}
${tile("tailnet", "Tailnet", mesh)}
</div>
<script>
const send = (mode) => console.log("pupa-mode\\t" + mode);
document.getElementById("offline").addEventListener("click", () => send("offline"));
document.getElementById("online").addEventListener("click", () => send("online"));
document.getElementById("tailnet").addEventListener("click", () => send("tailnet"));
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") send("cancel");
});
</script>
</body>
</html>`;

const messagePrefix = "pupa-mode\t";

export const askMode = (): Promise<DesktopModeChoice | undefined> =>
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
			if (mode === "offline" || mode === "online" || mode === "tailnet") {
				finish(mode);
			}
		});
		win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		win.webContents.on("will-navigate", (event) => {
			if (!event.url.startsWith("data:")) event.preventDefault();
		});
		void win.loadURL(
			`data:text/html;charset=utf-8,${encodeURIComponent(page)}`,
		);
		win.once("ready-to-show", () => win.show());
	});
