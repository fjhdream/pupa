import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import {
	installGlobalErrorHooks,
	ManualCopyDialogHost,
	RootErrorBoundary,
} from "./diagnostics/index.ts";
import { installPerfHandle, mark } from "./perf.ts";
import "./styles.css";
import { startTheme } from "./theme.ts";

installPerfHandle();
installGlobalErrorHooks();
mark("pupa:boot");
startTheme();

const root = document.getElementById("root");
if (root === null) throw new Error("index.html has no #root element.");

createRoot(root).render(
	<StrictMode>
		<RootErrorBoundary>
			<App />
		</RootErrorBoundary>
		<ManualCopyDialogHost />
	</StrictMode>,
);
