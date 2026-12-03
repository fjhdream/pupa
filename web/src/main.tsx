import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { installPerfHandle, mark } from "./perf.ts";
import "./styles.css";
import { startTheme } from "./theme.ts";

installPerfHandle();
mark("pupa:boot");
startTheme();

const root = document.getElementById("root");
if (root === null) throw new Error("index.html has no #root element.");

createRoot(root).render(
	<StrictMode>
		<App />
	</StrictMode>,
);
