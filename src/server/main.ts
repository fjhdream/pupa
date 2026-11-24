import { loadConfig } from "./config.ts";
import { createLogger } from "./log.ts";
import { createClaudeCodeRunner } from "./runners/claude-code.ts";
import { startServer } from "./start.ts";
import { DatabaseInUseError, LegacyDatabaseError } from "./store.ts";

const log = createLogger();
const { isolation, ...config } = loadConfig(process.env, {
	port: 8787,
	dataDir: "./data",
});

const refuseToStart = (event: string, hint: string) => {
	log.error(event, { dataDir: config.dataDir, hint });
	process.exit(1);
};

const start = async () => {
	try {
		return await startServer({
			...config,
			runners: { "claude-code": createClaudeCodeRunner(isolation) },
			log,
		});
	} catch (error) {
		if (error instanceof DatabaseInUseError) {
			return refuseToStart(
				"server.data_dir_in_use",
				"Another Pupa server is using this data directory. Stop it, or set PUPA_DATA_DIR to a different directory.",
			);
		}
		if (error instanceof LegacyDatabaseError) {
			return refuseToStart(
				"server.data_dir_from_single_user_version",
				"This data directory comes from the single-user version of Pupa, which this version cannot open. Move it elsewhere, or set PUPA_DATA_DIR to a new directory.",
			);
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
