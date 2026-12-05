import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import type { MachineProgramsReport } from "../../packages/contract/src/machine-api.ts";
import { DisplayName } from "../../packages/contract/src/web-api.ts";
import { linkLocalMachine } from "../machine/link.ts";
import type { Logger } from "../runtime/log.ts";
import type { Runners } from "../runtime/runner.ts";
import { newToken } from "../server/auth.ts";
import { entryUrl } from "../server/routes/session.ts";
import { startServer } from "../server/start.ts";

export type LocalPupa = {
	url: string;
	// Signs the person in. Whoever holds it is that person, so it goes only
	// to the browser on this computer, never into a log file.
	entryUrl: string;
	close(): Promise<void>;
};

const nameOr = (read: () => string, fallback: string) => {
	try {
		return DisplayName.safeParse(read().trim().slice(0, 60)).data ?? fallback;
	} catch {
		return fallback;
	}
};

export const namesOfThisComputer = () => ({
	personName: nameOr(() => userInfo().username, "我"),
	machineName: nameOr(hostname, "这台电脑"),
});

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
