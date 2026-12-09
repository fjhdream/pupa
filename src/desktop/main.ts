import { runnersForThisComputer } from "../runtime/runners/this-computer.ts";
import { runDesktop } from "./app.ts";

void runDesktop({
	runners: (isolation, workspacesRoot) =>
		runnersForThisComputer(isolation, workspacesRoot),
	show: true,
});
