import { readyReport } from "../packages/contract/src/programs.ts";
import { runDesktop } from "../src/desktop/app.ts";
import { localRunners } from "./runners.ts";

void runDesktop({
	runners: () => localRunners,
	probe: async () => readyReport(),
	show: false,
});
