const { contextBridge, ipcRenderer } = require("electron");

if (process.isMainFrame) {
	const initial = ipcRenderer.sendSync("pupa:language-get");
	if (initial) {
		let choice = initial.choice;
		let locale = initial.locale;
		const subscribers = new Set();
		ipcRenderer.on("pupa:language-changed", (_event, next, resolved) => {
			choice = next;
			locale = resolved;
			for (const notify of subscribers) notify(choice, locale);
		});
		contextBridge.exposeInMainWorld("pupaLanguage", {
			...initial,
			set(value) {
				if (value === "system" || value === "zh-CN" || value === "en") {
					ipcRenderer.send("pupa:language-set", value);
				}
			},
			onChange(notify) {
				if (typeof notify !== "function") return;
				subscribers.add(notify);
				if (choice !== initial.choice || locale !== initial.locale)
					notify(choice, locale);
				return () => subscribers.delete(notify);
			},
		});
	}

	if (initial && location.protocol !== "data:") {
		contextBridge.exposeInMainWorld(
			"pupaDesktopDiag",
			Object.freeze({
				writeClipboardText: (text) =>
					ipcRenderer.invoke("pupa:diag-clipboard-write", text),
				getDesktopDiagnostics: (request) =>
					ipcRenderer.invoke("pupa:diag-desktop-snapshot", request),
			}),
		);
	}
}
