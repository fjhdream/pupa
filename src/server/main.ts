import { ConfigError, loadConfig } from "./config.ts";
import { createLogger } from "./log.ts";
import { claudeCodeRunner } from "./runners/claude-code.ts";
import { startServer } from "./start.ts";
import { DatabaseInUseError } from "./store.ts";

const log = createLogger();

const refuseToStart = (
	event: string,
	fields: Readonly<Record<string, unknown>>,
): never => {
	log.error(event, fields);
	process.exit(1);
};

const readConfig = () => {
	try {
		return loadConfig(process.env, { port: 8787, dataDir: "./data" });
	} catch (error) {
		if (!(error instanceof ConfigError)) throw error;
		return refuseToStart("server.invalid_config", { hint: error.message });
	}
};

const config = readConfig();

const isPortInUse = (error: unknown) =>
	error instanceof Error && "code" in error && error.code === "EADDRINUSE";

const start = async () => {
	try {
		return await startServer({
			...config,
			runners: { "claude-code": claudeCodeRunner },
			log,
		});
	} catch (error) {
		if (error instanceof DatabaseInUseError) {
			return refuseToStart("server.data_dir_in_use", {
				dataDir: config.dataDir,
				hint: "Another Pupa server is using this data directory. Stop it, or set PUPA_DATA_DIR to a different directory.",
			});
		}
		if (isPortInUse(error)) {
			return refuseToStart("server.port_in_use", {
				port: config.port,
				hint: "Another program is listening on this port. Stop it, or set PORT to a different port.",
			});
		}
		throw error;
	}
};

const server = await start();

const stop = async (signal: NodeJS.Signals) => {
	log.info("server.stopping", { signal });
	await server.close();
	process.exit(0);
};

process.once("SIGINT", stop);
process.once("SIGTERM", stop);
