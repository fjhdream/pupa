import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import {
	installGlobalErrorHooks,
	ManualCopyDialogHost,
	RootErrorBoundary,
} from "./diagnostics/index.ts";
import { loadCopy, startLanguage, t, useLocale } from "./i18n.ts";
import { installPerfHandle, mark } from "./perf.ts";
import "./styles.css";
import { startTheme } from "./theme.ts";

installPerfHandle();
installGlobalErrorHooks();
mark("pupa:boot");
startTheme();
startLanguage();

const root = document.getElementById("root");
if (root === null) throw new Error("index.html has no #root element.");

function LocalizedApp() {
	useLocale();
	return (
		<>
			<RootErrorBoundary>
				<App />
			</RootErrorBoundary>
			<ManualCopyDialogHost />
		</>
	);
}

const app = createRoot(root);
try {
	await loadCopy();
	app.render(
		<StrictMode>
			<LocalizedApp />
		</StrictMode>,
	);
} catch {
	app.render(
		<main role="alert">
			<p>
				{t(
					"无法载入界面文字。请检查连接并刷新。",
					"Couldn’t load the interface. Check your connection and reload.",
				)}
			</p>
			<button
				className="button button-primary"
				type="button"
				onClick={() => location.reload()}
			>
				{t("刷新页面", "Reload")}
			</button>
		</main>,
	);
}
