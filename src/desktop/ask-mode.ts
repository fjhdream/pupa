import { BrowserWindow } from "electron";

const tile = (
	id: "offline" | "online",
	label: string,
	icon: string,
) => `<button id="${id}" type="button">
${icon}
<span>${label}</span>
</button>`;

const laptop = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.75" y="3" width="10.5" height="7.5" rx="1.25"/><path d="M1.25 13h13.5"/></svg>`;

const cloud = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.8 12.2h6.3a2.4 2.4 0 0 0 .3-4.78 3.1 3.1 0 0 0-5.9-.55 2.2 2.2 0 0 0-.7 5.33z"/></svg>`;

const page = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>Pupa</title>
<style>
:root { color-scheme: light; --paper: #fffefa; --ink: #23231f; --accent: #c63b19; --line: #d8d4c8; --wash: #f7e7db; }
@media (prefers-color-scheme: dark) {
  :root { color-scheme: dark; --paper: #1d1c19; --ink: #f5f2e8; --accent: #ff9875; --line: #535047; --wash: #47291f; }
}
body {
  margin: 0;
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  background: var(--paper);
  color: var(--ink);
  font: 15px -apple-system, "Segoe UI", "PingFang SC", sans-serif;
}
.logo { width: 44px; height: 44px; color: var(--ink); margin-bottom: 28px; }
.choices { display: flex; gap: 16px; width: 100%; padding: 0 28px; box-sizing: border-box; }
button {
  flex: 1;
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
  box-shadow: 0 1px 2px rgb(0 0 0 / 4%);
}
button svg { width: 28px; height: 28px; color: var(--accent); }
button:hover { background: var(--wash); border-color: var(--accent); }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
</style>
</head>
<body>
<svg class="logo" viewBox="-10 -2 80 80" fill="currentColor" fill-rule="evenodd" role="img" aria-label="Pupa">
	<path d="M0 5 13 1v8C17 3 23 0 31 0c14 0 24 11 24 27C55 44 44 56 28 56c-6 0-11-2-15-5v20L0 75Zm13 29c0 7 6 12 13 12 10 0 15-8 15-18 0-11-5-17-14-17-8 0-14 7-14 16Z" />
</svg>
<div class="choices">
${tile("offline", "本地", laptop)}
${tile("online", "联网", cloud)}
</div>
<script>
const send = (mode) => console.log("pupa-mode\\t" + mode);
document.getElementById("offline").addEventListener("click", () => send("offline"));
document.getElementById("online").addEventListener("click", () => send("online"));
</script>
</body>
</html>`;

const messagePrefix = "pupa-mode\t";

export const askMode = (): Promise<"offline" | "online" | undefined> =>
	new Promise((resolve) => {
		const parent =
			BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
		const win = new BrowserWindow({
			width: 520,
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
		const finish = (mode: "offline" | "online" | undefined) => {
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
			if (mode === "offline" || mode === "online") finish(mode);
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
