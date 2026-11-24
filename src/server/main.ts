import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createLogger } from "./log.ts";
import { createClaudeCodeRunner } from "./runners/claude-code.ts";
import { DatabaseInUseError, LegacyDatabaseError } from "./store.ts";

const log = createLogger();
const config = loadConfig(process.env);

const refuseToStart = (event: string, hint: string) => {
	log.error(event, { dataDir: config.dataDir, hint });
	process.exit(1);
};

const open = () => {
	try {
		return createApp({
			dataDir: config.dataDir,
			runners: {
				"claude-code": createClaudeCodeRunner({
					denyRead: [config.dataDir],
					allowRead: config.agentAllowRead,
					allowDomains: config.agentAllowDomains,
				}),
			},
			host: config.host,
			publicUrl: config.publicUrl,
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

const pupa = open();

const server = serve(
	{ fetch: pupa.app.fetch, hostname: config.host, port: config.port },
	(info) => {
		log.info("server.listening", {
			url: config.publicUrl?.href ?? `http://${config.host}:${info.port}`,
			dataDir: config.dataDir,
		});
		if (config.publicUrl === undefined && config.host !== "127.0.0.1") {
			log.info("server.public_url_missing", {
				hint: "Without PUPA_PUBLIC_URL the server answers only requests addressed to localhost. Set it to the address people open.",
			});
		}
	},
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
