import { join } from "node:path";
import type { MachineProgramsReport } from "../../packages/contract/src/machine-api.ts";
import { linkLocalMachine } from "../machine/link.ts";
import type { Logger } from "../runtime/log.ts";
import type { Runners } from "../runtime/runner.ts";
import { entryUrl, newToken } from "../server/modules/accounts/index.ts";
import { startServer } from "../server/start.ts";

export type LocalPupa = {
	url: string;
	// Signs the person in. Whoever holds it is that person, so it goes only
	// to the browser on this computer, never into a log file.
	entryUrl: string;
	close(): Promise<void>;
};

export { namesOfThisComputer } from "./computer-names.ts";

export const startLocal = async ({
	dataDir,
	webDir,
	port,
	runners,
	probe,
	workspacesRoot,
	machineName,
	personName,
	log,
}: {
	dataDir: string;
	webDir: string;
	port: number;
	runners: Runners;
	probe?: (signal: AbortSignal) => Promise<MachineProgramsReport["programs"]>;
	workspacesRoot: string;
	machineName: string;
	personName: string;
	log: Logger;
}): Promise<LocalPupa> => {
	const entryKey = newToken.entry();
	const server = await startServer({
		dataDir,
		port,
		runners,
		log,
		web: { root: webDir },
		mode: {
			kind: "local",
			person: { displayName: personName },
			entryKey,
			computer: {
				bindingDir: join(dataDir, "machine"),
				workspacesRoot,
				machineName,
				connect: linkLocalMachine({
					runners,
					...(probe === undefined ? {} : { probe }),
				}),
			},
		},
	});
	return {
		url: server.url,
		entryUrl: entryUrl(server.url, entryKey),
		close: server.close,
	};
};
