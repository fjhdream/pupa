import { BrowserWindow } from "electron";
import { parseServerUrl, unencryptedWarning } from "./server-url.ts";

const page = (current: string) => `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>连接到服务</title>
<style>
body { font: 14px -apple-system, "Segoe UI", sans-serif; margin: 20px; color: #1a1a1a; }
label { display: block; margin-bottom: 8px; }
input { width: 100%; box-sizing: border-box; font: inherit; padding: 8px; }
#warn, #error { min-height: 1.2em; margin: 8px 0; }
#warn { color: #8a4b00; }
#error { color: #9b1c1c; }
.actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 12px; }
button { font: inherit; padding: 6px 14px; }
</style>
</head>
<body>
<label for="url">服务地址</label>
<input id="url" autofocus value=${JSON.stringify(current)} placeholder="https://pupa.example.com" autocomplete="off">
<p id="warn" hidden></p>
<p id="error"></p>
<div class="actions">
<button id="cancel" type="button">取消</button>
<button id="ok" type="button">连接</button>
</div>
<script>
const warningText = ${JSON.stringify(unencryptedWarning)};
const url = document.getElementById("url");
const warn = document.getElementById("warn");
const send = (kind, payload) => console.log("pupa-server\\t" + kind + "\\t" + payload);
const loopback = (host) => host === "localhost" || host === "::1" || host === "[::1]" || /^127(\\.\\d{1,3}){3}$/.test(host);
const refresh = () => {
  let show = false;
  try {
    const parsed = new URL(url.value.trim());
    show = parsed.protocol === "http:" && !loopback(parsed.hostname);
  } catch {}
  warn.hidden = !show;
  warn.textContent = show ? warningText : "";
};
url.addEventListener("input", refresh);
document.getElementById("ok").addEventListener("click", () => send("submit", url.value));
document.getElementById("cancel").addEventListener("click", () => send("cancel", ""));
url.addEventListener("keydown", (event) => {
  if (event.key === "Enter") send("submit", url.value);
  if (event.key === "Escape") send("cancel", "");
});
refresh();
</script>
</body>
</html>`;

const messagePrefix = "pupa-server\t";

export const askServerUrl = (
	current: string | undefined,
): Promise<string | undefined> =>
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
			title: "连接到服务",
			webPreferences: {
				sandbox: true,
				contextIsolation: true,
				nodeIntegration: false,
			},
		});
		let settled = false;
		const finish = (origin: string | undefined) => {
			if (settled) return;
			settled = true;
			resolve(origin);
			if (!win.isDestroyed()) win.close();
		};
		const showError = (message: string) => {
			if (win.isDestroyed()) return;
			void win.webContents.executeJavaScript(
				`document.getElementById("error").textContent = ${JSON.stringify(message)}`,
			);
		};
		win.on("closed", () => finish(undefined));
		win.webContents.on("console-message", (details, _level, message) => {
			const text = `${message || details.message || ""}`.trim();
			if (!text.startsWith(messagePrefix)) return;
			const rest = text.slice(messagePrefix.length);
			const tab = rest.indexOf("\t");
			const kind = tab === -1 ? rest : rest.slice(0, tab);
			const payload = tab === -1 ? "" : rest.slice(tab + 1);
			if (kind === "cancel") {
				finish(undefined);
				return;
			}
			if (kind !== "submit") return;
			const parsed = parseServerUrl(payload);
			if (!parsed.ok) {
				showError(parsed.message);
				return;
			}
			finish(parsed.origin);
		});
		win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		win.webContents.on("will-navigate", (event) => {
			if (!event.url.startsWith("data:")) event.preventDefault();
		});
		void win.loadURL(
			`data:text/html;charset=utf-8,${encodeURIComponent(page(current ?? ""))}`,
		);
		win.once("ready-to-show", () => win.show());
	});
