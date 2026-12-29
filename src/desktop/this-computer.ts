import { join } from "node:path";
import type { MachineProgramsReport } from "../../packages/contract/src/machine-api.ts";
import { machineNameOfThisComputer } from "../machine/computer-names.ts";
import type { AppLauncher } from "../machine/resident.ts";
import type { Logger } from "../runtime/log.ts";
import type { Runners } from "../runtime/runner.ts";
import { followRemoteSignIn, serverSession } from "./follow-sign-in.ts";
import { connectRemoteMachine } from "./remote-machine.ts";
import { leaveServer, linkResidentMachine } from "./resident-machine.ts";

/** Keeps this computer connected to a server while somebody is signed in there. */
export function connectThisComputer({
	origin,
	jar,
	userData,
	workspacesRoot,
	resident,
	runners,
	probe,
	log,
	onChange,
}: {
	origin: string;
	jar: Electron.Session;
	userData: string;
	workspacesRoot: string;
	resident: AppLauncher | undefined;
	runners: Runners;
	probe?: (signal: AbortSignal) => Promise<MachineProgramsReport["programs"]>;
	log: Logger;
	onChange(): void;
}) {
	const machineName = machineNameOfThisComputer();
	return followRemoteSignIn({
		...serverSession(jar, origin),
		log,
		onChange,
		leave: () => leaveServer(origin, log),
		start: async (cookie, signal, confirmRevoked) => {
			const { linkLocalMachine } = await import("../machine/link.ts");
			return connectRemoteMachine({
				serverUrl: origin,
				cookie,
				machineName,
				workspacesRoot,
				bindingDir: join(
					userData,
					"server-machines",
					encodeURIComponent(origin),
				),
				log,
				signal,
				confirmRevoked,
				connect: linkResidentMachine(
					resident,
					linkLocalMachine({ runners, probe }),
				),
			});
		},
	});
}
