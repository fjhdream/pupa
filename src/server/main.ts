import { loadConfig } from "./config.ts";
import { createLogger } from "./log.ts";
import { claudeCodeRunner } from "./runners/claude-code.ts";
import { startServer } from "./start.ts";
import { DatabaseInUseError } from "./store.ts";

const log = createLogger();
const config = loadConfig(process.env, { port: 8787, dataDir: "./data" });

const start = async () => {
	try {
		return await startServer({
			...config,
			runners: { "claude-code": claudeCodeRunner },
			log,
		});
	} catch (error) {
		if (!(error instanceof DatabaseInUseError)) throw error;
		log.error("server.data_dir_in_use", {
			dataDir: config.dataDir,
			hint: "Another Pupa server is using this data directory. Stop it, or set PUPA_DATA_DIR to a different directory.",
		});
		process.exit(1);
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
