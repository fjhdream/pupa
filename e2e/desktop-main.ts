import { fileURLToPath } from "node:url";
import { app } from "electron";
import { readyReport } from "../packages/contract/src/programs.ts";
import { runDesktop } from "../src/desktop/app.ts";
import { localRunners } from "./runners.ts";

const updateBundle = process.env.PUPA_E2E_UPDATE_BUNDLE?.trim();

// A home whose service manager is a fake. SHLVL keeps the app from replacing
// PATH with the login shell's, which would reach the real launchctl.
const residentHome = process.env.PUPA_E2E_RESIDENT_HOME;
if (residentHome !== undefined) {
	process.env.HOME = residentHome;
	process.env.PATH = `${residentHome}/service-bin:/usr/bin:/bin`;
	process.env.SHLVL = "1";
}

app.setPath("documents", app.getPath("userData"));

void runDesktop({
	runners: () => localRunners,
	probe: async () => readyReport(),
	show: false,
	...(residentHome === undefined
		? {}
		: {
				resident: {
					kind: "app",
					executable: process.execPath,
					entry: fileURLToPath(
						new URL("../src/machine/main.ts", import.meta.url),
					),
					version: app.getVersion(),
				},
			}),
	...(updateBundle === undefined || updateBundle === ""
		? {}
		: {
				update: {
					bundlePath: updateBundle,
					currentVersion: "0.1.5",
					initialDelayMs: 50,
				},
			}),
});
