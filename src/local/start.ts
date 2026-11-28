import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import type { MachineProgramsReport } from "../../packages/contract/src/machine-api.ts";
import { DisplayName } from "../../packages/contract/src/web-api.ts";
import { linkLocalMachine } from "../machine/link.ts";
import type { Logger } from "../runtime/log.ts";
import type { Runners } from "../runtime/runner.ts";
import { newToken } from "../server/auth.ts";
import { entryUrl } from "../server/routes/session.ts";
import { type RunningServer, startServer } from "../server/start.ts";
import { openLocalDatabase } from "./database.ts";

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

// The person and the machine as this computer names them.
export const namesOfThisComputer = () => ({
	personName: nameOr(() => userInfo().username, "我"),
	machineName: nameOr(hostname, "这台电脑"),
});

// Runs the whole of Pupa on this computer: its own database, a server that
// answers only this computer, and this computer as its machine.
export const startLocal = async ({
	dataDir,
	webDir,
	port,
	runners,
	probe,
	workspaceDir,
	machineName,
	personName,
	log,
}: {
	dataDir: string;
	webDir: string;
	port: number;
	runners: Runners;
	probe?: (signal: AbortSignal) => Promise<MachineProgramsReport["programs"]>;
	workspaceDir: string;
	machineName: string;
	personName: string;
	log: Logger;
}): Promise<LocalPupa> => {
	const database = await openLocalDatabase({ dataDir, log });
	const entryKey = newToken.entry();
	let server: RunningServer;
	try {
		server = await startServer({
			dataDir,
			databaseUrl: database.url,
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
					workspaceDir,
					machineName,
					connect: linkLocalMachine({
						runners,
						...(probe === undefined ? {} : { probe }),
					}),
				},
			},
		});
	} catch (error) {
		await database.stop();
		throw error;
	}
	return {
		url: server.url,
		entryUrl: entryUrl(server.url, entryKey),
		close: async () => {
			await server.close();
			await database.stop();
		},
	};
};
