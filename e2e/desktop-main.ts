import { readyReport } from "../packages/contract/src/programs.ts";
import { runDesktop } from "../src/desktop/app.ts";
import { localRunners } from "./runners.ts";

const updateBundle = process.env.PUPA_E2E_UPDATE_BUNDLE?.trim();

void runDesktop({
	runners: () => localRunners,
	probe: async () => readyReport(),
	show: false,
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
