import { join } from "node:path";
import type { MachineProgramsReport } from "../../packages/contract/src/machine-api.ts";
import { linkLocalMachine } from "../machine/link.ts";
import type { Logger } from "../runtime/log.ts";
import { isTailnetHost } from "../runtime/loopback.ts";
import type { Runners } from "../runtime/runner.ts";
import type { ServerExposure } from "../runtime/tailscale/index.ts";
import type { TailscaleOverlayConfig } from "../server/mode.ts";
import { entryUrl, newToken } from "../server/modules/accounts/index.ts";
import { startServer } from "../server/start.ts";

export type LocalPupa = {
	url: string;
	publicUrl?: string;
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
	tailscale,
	exposure,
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
	tailscale?: TailscaleOverlayConfig;
	exposure?: ServerExposure;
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
			...(tailscale === undefined ? {} : { tailscale }),
			...(exposure === undefined ? {} : { exposure }),
			computer: {
				bindingDir: join(dataDir, "machine"),
				workspacesRoot,
				machineName,
				connect: linkLocalMachine({
					runners,
					...(probe === undefined ? {} : { probe }),
					allowTailnetHttp:
						(tailscale?.mode === "direct" &&
							tailscale.allowTailnetHttp === true) ||
						(exposure?.publicUrl?.protocol === "http:" &&
							isTailnetHost(exposure.publicUrl.hostname)),
				}),
			},
		},
	});
	const entryBase =
		(tailscale?.mode === "direct" || exposure?.tls !== undefined) &&
		server.publicUrl !== undefined
			? server.publicUrl
			: server.url;
	return {
		url: server.url,
		...(server.publicUrl === undefined ? {} : { publicUrl: server.publicUrl }),
		entryUrl: entryUrl(entryBase, entryKey),
		close: server.close,
	};
};
