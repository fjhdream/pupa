import { readyReport } from "../packages/contract/src/programs.ts";
import { runDesktop } from "../src/desktop/app.ts";
import { scriptedRunners } from "./runners.ts";

const scripted = scriptedRunners["claude-code"];

void runDesktop({
	runners: () => ({
		"claude-code": scripted,
		codex: scripted,
		cursor: scripted,
	}),
	probe: async () => readyReport(),
	show: false,
});
