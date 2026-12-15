import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "../runtime/log.ts";
import { runnersForThisComputer } from "../runtime/runners/this-computer.ts";
import {
	TailscaleExposureError,
	TailscaleFunnelForbiddenError,
} from "../runtime/tailscale/index.ts";
import { ConfigError, loadConfig } from "../server/config.ts";
import { DatabaseInUseError } from "../server/store.ts";
import { namesOfThisComputer, startLocal } from "./start.ts";

const log = createLogger();

const refuseToStart = async (
	event: string,
	fields: Readonly<Record<string, unknown>>,
): Promise<never> => {
	log.error(event, fields);
	await new Promise((written) => process.stderr.write("", written));
	process.exit(1);
};

const readConfig = async () => {
	try {
		return loadConfig(
			process.env,
			{
				port: 8787,
				dataDir: "./data/local",
				webDir: fileURLToPath(new URL("../../dist/web", import.meta.url)),
			},
			"local",
		);
	} catch (error) {
		if (!(error instanceof ConfigError)) throw error;
		return refuseToStart("local.invalid_config", { hint: error.message });
	}
};

const { isolation, webDir, dataDir, port, mode } = await readConfig();

const isPortInUse = (error: unknown) =>
	error instanceof Error && "code" in error && error.code === "EADDRINUSE";

const start = async () => {
	try {
		const workspacesRoot = join(dataDir, "machine-workspaces");
		return await startLocal({
			dataDir,
			webDir,
			port,
			runners: runnersForThisComputer(isolation, workspacesRoot),
			workspacesRoot,
			...namesOfThisComputer(),
			...(mode.tailscale === undefined ? {} : { tailscale: mode.tailscale }),
			log,
		});
	} catch (error) {
		if (error instanceof DatabaseInUseError) {
			return refuseToStart("local.data_in_use", {
				dataDir,
				hint: "Another Pupa is using this data folder. Quit it, or set PUPA_DATA_DIR to another folder.",
			});
		}
		if (isPortInUse(error)) {
			return refuseToStart("local.port_in_use", {
				port,
				hint: "Another program is listening on this port. Stop it, or set PORT to a different port.",
			});
		}
		if (
			error instanceof TailscaleExposureError ||
			error instanceof TailscaleFunnelForbiddenError
		) {
			return refuseToStart("local.tailscale_failed", {
				hint: error.message,
			});
		}
		throw error;
	}
};

const pupa = await start();
if (pupa.publicUrl !== undefined) {
	log.info("local.tailscale_ready", { url: pupa.publicUrl });
}
log.info("local.open", {
	url: pupa.entryUrl,
	hint: "Open this link in a browser on this computer. It signs you in to Pupa.",
});

const stop = async (signal: NodeJS.Signals) => {
	log.info("local.stopping", { signal });
	await pupa.close();
	process.exit(0);
};

process.once("SIGINT", stop);
process.once("SIGTERM", stop);
