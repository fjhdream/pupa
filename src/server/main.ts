import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createLogger } from "./log.ts";
import { claudeCodeRunner } from "./runners/claude-code.ts";

const log = createLogger();
const config = loadConfig(process.env);
const pupa = createApp({
	dataDir: config.dataDir,
	runners: { "claude-code": claudeCodeRunner },
	userName: config.userName,
	log,
});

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
