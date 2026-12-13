const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld(
	"pupaDesktopDiag",
	Object.freeze({
		writeClipboardText: (text) =>
			ipcRenderer.invoke("pupa:diag-clipboard-write", text),
		getDesktopDiagnostics: () =>
			ipcRenderer.invoke("pupa:diag-desktop-snapshot"),
	}),
);
