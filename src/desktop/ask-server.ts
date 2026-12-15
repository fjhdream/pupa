import { BrowserWindow } from "electron";
import {
	parseServerUrl,
	tailnetHttpWarning,
	unencryptedWarning,
} from "./server-url.ts";

export type AskServerUrlOptions = {
	tailnet?: boolean;
	allowTailnetHttp?: boolean;
};

const page = (current: string, options: AskServerUrlOptions) => {
	const tailnet = options.tailnet === true;
	const initialAllowTailnetHttp = options.allowTailnetHttp === true;
	const title = tailnet ? "连接到 Tailnet 服务" : "连接到服务";
	const fieldLabel = tailnet ? "Tailnet 服务地址" : "服务地址";
	const placeholder = tailnet
		? "https://pupa.your-tailnet.ts.net"
		: "https://pupa.example.com";
	const showCheckboxInitially = tailnet || initialAllowTailnetHttp;

	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
:root {
  color-scheme: light;
  --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif;
  --paper: #fffefa;
  --surface: #f6f5ef;
  --ink: #23231f;
  --ink-muted: #59584f;
  --accent: #c63b19;
  --accent-fill: #c63b19;
  --accent-fill-hover: #ac3012;
  --on-accent: #ffffff;
  --line: #d8d4c8;
  --control-border: #8a877c;
  --wash: #f7e7db;
  --warn: #8a5a00;
  --danger: #af273c;
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --paper: #1d1c19;
    --surface: #23221e;
    --ink: #f5f2e8;
    --ink-muted: #c1bdb1;
    --accent: #ff9875;
    --accent-fill: #c43b1c;
    --accent-fill-hover: #cf401e;
    --on-accent: #ffffff;
    --line: #535047;
    --control-border: #858175;
    --wash: #47291f;
    --warn: #f0c66a;
    --danger: #ff8897;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 22px 24px 20px;
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  background: var(--paper);
  color: var(--ink);
  font: 14px/1.5 var(--font-sans);
}
label.field-label {
  display: block;
  margin-bottom: 8px;
  font-weight: 500;
}
input[type="url"] {
  width: 100%;
  font: inherit;
  padding: 8px 10px;
  border: 1px solid var(--control-border);
  border-radius: 6px;
  background: var(--paper);
  color: var(--ink);
  transition: border-color 0.15s ease;
}
input[type="url"]::placeholder { color: var(--ink-muted); }
input[type="url"]:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; border-color: var(--accent); }
.check-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-top: 12px;
  font-size: 13px;
  color: var(--ink-muted);
  cursor: pointer;
}
.check-row[hidden] { display: none; }
.check-row input[type="checkbox"] {
  margin: 3px 0 0;
  accent-color: var(--accent-fill);
  flex-shrink: 0;
}
.check-row input[type="checkbox"]:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
#warn, #error {
  margin: 10px 0 0;
  font-size: 13px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
#warn { color: var(--warn); }
#error { color: var(--danger); min-height: 1.45em; }
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  justify-content: flex-end;
  margin-top: auto;
  padding-top: 16px;
}
button {
  font: inherit;
  font-weight: 500;
  padding: 7px 16px;
  border-radius: 6px;
  border: 1px solid var(--control-border);
  background: var(--paper);
  color: var(--ink);
  cursor: pointer;
  transition: background-color 0.15s ease, border-color 0.15s ease;
}
button:hover { background: var(--surface); }
button.primary {
  border-color: var(--accent-fill);
  background: var(--accent-fill);
  color: var(--on-accent);
}
button.primary:hover {
  border-color: var(--accent-fill-hover);
  background: var(--accent-fill-hover);
}
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition: none !important; animation: none !important; }
}
</style>
</head>
<body>
<label class="field-label" for="url">${fieldLabel}</label>
<input id="url" type="url" autofocus value=${JSON.stringify(current)} placeholder=${JSON.stringify(placeholder)} autocomplete="off">
<label id="tailnet-http-row" class="check-row" for="allow-tailnet-http"${showCheckboxInitially ? "" : " hidden"}>
  <input id="allow-tailnet-http" type="checkbox"${initialAllowTailnetHttp ? " checked" : ""}>
  <span>允许通过 WireGuard 使用 http://（无 TLS 与 Secure Cookie）</span>
</label>
<p id="warn" aria-live="polite" hidden></p>
<p id="error" role="alert"></p>
<div class="actions">
<button id="cancel" type="button">取消</button>
<button id="ok" class="primary" type="button">连接</button>
</div>
<script>
const tailnetMode = ${JSON.stringify(tailnet)};
const warningText = ${JSON.stringify(unencryptedWarning)};
const tailnetWarningText = ${JSON.stringify(tailnetHttpWarning)};
const url = document.getElementById("url");
const checkboxRow = document.getElementById("tailnet-http-row");
const allowTailnetHttp = document.getElementById("allow-tailnet-http");
const warn = document.getElementById("warn");
const errorEl = document.getElementById("error");
const send = (kind, payload) => console.log("pupa-server\\t" + kind + "\\t" + payload);
const loopback = (host) => host === "localhost" || host === "::1" || host === "[::1]" || /^127(\\.\\d{1,3}){3}$/.test(host);
const isTailnetHost = (rawHost) => {
  const host = rawHost.replace(/^\\[|\\]$/g, "").replace(/\\.$/, "").toLowerCase();
  if (host === "100.100.100.100" || host === "::ffff:100.100.100.100" || host === "::ffff:6464:6464") return false;
  if (host.endsWith(".ts.net") && host.split(".").length >= 3) return true;
  if (/^100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.\\d{1,3}\\.\\d{1,3}$/.test(host)) return true;
  if (/^::ffff:100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.\\d{1,3}\\.\\d{1,3}$/.test(host)) return true;
  if (/^::ffff:64(?:[4-7][0-9a-f]):[0-9a-f]{1,4}$/.test(host)) return true;
  if (/^fd7a:115c:a1e0(?::|$)/.test(host)) return true;
  return false;
};
const submit = () => send("submit", JSON.stringify({ url: url.value, allowTailnetHttp: allowTailnetHttp.checked }));
const refresh = () => {
  let showWarn = "";
  let tailnetHttp = false;
  try {
    const parsed = new URL(url.value.trim());
    if (parsed.protocol === "http:" && isTailnetHost(parsed.hostname)) {
      tailnetHttp = true;
      if (allowTailnetHttp.checked) showWarn = tailnetWarningText;
    } else if (!tailnetMode && parsed.protocol === "http:" && !loopback(parsed.hostname)) {
      showWarn = warningText;
    }
  } catch {}
  checkboxRow.hidden = !(tailnetMode || tailnetHttp || allowTailnetHttp.checked);
  warn.hidden = showWarn === "";
  warn.textContent = showWarn;
};
url.addEventListener("input", () => {
  errorEl.textContent = "";
  refresh();
});
allowTailnetHttp.addEventListener("change", () => {
  errorEl.textContent = "";
  refresh();
});
document.getElementById("ok").addEventListener("click", submit);
document.getElementById("cancel").addEventListener("click", () => send("cancel", ""));
url.addEventListener("keydown", (event) => {
  if (event.key === "Enter") submit();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") send("cancel", "");
});
refresh();
</script>
</body>
</html>`;
};

const messagePrefix = "pupa-server\t";

const parseSubmitPayload = (
	payload: string,
): { url: string; allowTailnetHttp: boolean } => {
	try {
		const decoded = JSON.parse(payload) as unknown;
		if (
			decoded !== null &&
			typeof decoded === "object" &&
			typeof (decoded as { url?: unknown }).url === "string"
		) {
			return {
				url: (decoded as { url: string }).url,
				allowTailnetHttp:
					(decoded as { allowTailnetHttp?: unknown }).allowTailnetHttp === true,
			};
		}
	} catch {}
	return { url: payload, allowTailnetHttp: false };
};

export const askServerUrl = (
	current: string | undefined,
	options: AskServerUrlOptions = {},
): Promise<string | undefined> =>
	new Promise((resolve) => {
		const title =
			options.tailnet === true ? "连接到 Tailnet 服务" : "连接到服务";
		const parent =
			BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
		const win = new BrowserWindow({
			width: 480,
			height: 320,
			...(parent === undefined ? {} : { parent, modal: true }),
			show: false,
			resizable: false,
			minimizable: false,
			maximizable: false,
			fullscreenable: false,
			autoHideMenuBar: true,
			title,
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
			const submitted = parseSubmitPayload(payload);
			const parsed = parseServerUrl(submitted.url, {
				allowTailnetHttp: submitted.allowTailnetHttp,
				tailnetOnly: options.tailnet,
			});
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
			`data:text/html;charset=utf-8,${encodeURIComponent(page(current ?? "", options))}`,
		);
		win.once("ready-to-show", () => win.show());
	});
