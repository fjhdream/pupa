import { ConfigError, loadConfig } from "./config.ts";
import { createLogger } from "./log.ts";
import { createClaudeCodeRunner } from "./runners/claude-code.ts";
import { startServer } from "./start.ts";
import { DatabaseInUseError, LegacyDatabaseError } from "./store.ts";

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
		return loadConfig(process.env, { port: 8787, dataDir: "./data" });
	} catch (error) {
		if (!(error instanceof ConfigError)) throw error;
		return refuseToStart("server.invalid_config", { hint: error.message });
	}
};

const { isolation, ...config } = await readConfig();

const isPortInUse = (error: unknown) =>
	error instanceof Error && "code" in error && error.code === "EADDRINUSE";

const start = async () => {
	try {
		return await startServer({
			...config,
			runners: { "claude-code": createClaudeCodeRunner(isolation) },
			log,
		});
	} catch (error) {
		if (error instanceof DatabaseInUseError) {
			return refuseToStart("server.data_dir_in_use", {
				dataDir: config.dataDir,
				hint: "Another Pupa server is using this data directory. Stop it, or set PUPA_DATA_DIR to a different directory.",
			});
		}
		if (error instanceof LegacyDatabaseError) {
			return refuseToStart("server.data_dir_from_single_user_version", {
				dataDir: config.dataDir,
				hint: "This data directory comes from the single-user version of Pupa, which this version cannot open. Move it elsewhere, or set PUPA_DATA_DIR to a new directory.",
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
