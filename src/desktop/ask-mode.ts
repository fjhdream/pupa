import { BrowserWindow } from "electron";
import { defaultCloudOrigin } from "./server-url.ts";

const page = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>选择模式</title>
<style>
body { font: 14px -apple-system, "Segoe UI", sans-serif; margin: 20px; color: #1a1a1a; }
h1 { font-size: 16px; font-weight: 600; margin: 0 0 16px; }
button { display: block; width: 100%; box-sizing: border-box; text-align: left; font: inherit; padding: 6px 14px; }
p { margin: 8px 0 12px; }
</style>
</head>
<body>
<h1>选择模式</h1>
<button id="offline" type="button">只用这台电脑</button>
<p>数据只在这台电脑上。</p>
<button id="online" type="button">联网</button>
<p>连接到 ${defaultCloudOrigin}。</p>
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
			width: 440,
			height: 280,
			...(parent === undefined ? {} : { parent, modal: true }),
			show: false,
			resizable: false,
			minimizable: false,
			maximizable: false,
			fullscreenable: false,
			autoHideMenuBar: true,
			title: "选择模式",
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
