import { runnersForThisComputer } from "../local/runners.ts";
import { runDesktop } from "./app.ts";

void runDesktop({
	runners: (isolation, workspacesRoot) =>
		runnersForThisComputer(isolation, workspacesRoot),
	show: true,
});
