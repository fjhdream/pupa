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
body {
  margin: 0;
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  background: #fff;
  color: #1f1f1d;
  font: 15px -apple-system, "Segoe UI", "PingFang SC", sans-serif;
}
.logo { width: 44px; height: 44px; color: #2f5bd3; margin-bottom: 28px; }
.choices { display: flex; gap: 16px; width: 100%; padding: 0 28px; box-sizing: border-box; }
button {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  height: 148px;
  border: 1px solid #d7d6d1;
  border-radius: 8px;
  background: #fff;
  color: #1f1f1d;
  font: inherit;
  font-weight: 500;
  cursor: pointer;
  box-shadow: 0 1px 2px rgb(0 0 0 / 4%);
}
button svg { width: 28px; height: 28px; color: #2f5bd3; }
button:hover { background: #edf1fc; border-color: #2f5bd3; }
button:focus-visible { outline: 2px solid #2f5bd3; outline-offset: 2px; }
</style>
</head>
<body>
<svg class="logo" viewBox="0 0 100 100" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M24 12H76Q90 12 90 26V66Q90 80 76 80H48L24 94V80Q10 80 10 66V26Q10 12 24 12ZM44 45A10 10 0 1 0 24 45A10 10 0 1 0 44 45ZM57 35Q54 35 54 38V52Q54 55 57 55H71Q74 55 74 52V38Q74 35 71 35Z"/></svg>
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
