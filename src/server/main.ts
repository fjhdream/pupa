import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createLogger } from "./log.ts";
import { claudeCodeRunner } from "./runners/claude-code.ts";
import { DatabaseInUseError } from "./store.ts";

const log = createLogger();
const config = loadConfig(process.env);
const open = () => {
	try {
		return createApp({
			dataDir: config.dataDir,
			runners: { "claude-code": claudeCodeRunner },
			userName: config.userName,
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

const pupa = open();

const server = serve(
	{ fetch: pupa.app.fetch, hostname: "127.0.0.1", port: config.port },
	(info) =>
		log.info("server.listening", {
			url: `http://127.0.0.1:${info.port}`,
			dataDir: config.dataDir,
		}),
);

const stop = async (signal: NodeJS.Signals) => {
	log.info("server.stopping", { signal });
	server.close();
	if ("closeAllConnections" in server) server.closeAllConnections();
	await pupa.close();
	process.exit(0);
};

process.once("SIGINT", stop);
process.once("SIGTERM", stop);
