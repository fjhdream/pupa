import { fileURLToPath } from "node:url";
import { createLogger } from "../runtime/log.ts";
import { createClaudeCodeRunner } from "../runtime/runners/claude-code.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { startServer } from "./start.ts";
import { DatabaseInUseError } from "./store.ts";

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
		return loadConfig(process.env, {
			port: 8787,
			dataDir: "./data",
			webDir: fileURLToPath(new URL("../../dist/web", import.meta.url)),
		});
	} catch (error) {
		if (!(error instanceof ConfigError)) throw error;
		return refuseToStart("server.invalid_config", { hint: error.message });
	}
};

const { isolation, webDir, ...config } = await readConfig();

const isPortInUse = (error: unknown) =>
	error instanceof Error && "code" in error && error.code === "EADDRINUSE";

const start = async () => {
	try {
		return await startServer({
			...config,
			web: { root: webDir },
			runners: { "claude-code": createClaudeCodeRunner(isolation) },
			log,
		});
	} catch (error) {
		if (error instanceof DatabaseInUseError) {
			return refuseToStart("server.database_in_use", {
				database: error.database,
				hint: "Another Pupa server is using this database. Stop it. Rooms, the run scheduler, and machine connections live in this process, so only one server may hold the database.",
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
