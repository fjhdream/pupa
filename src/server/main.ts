import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "../runtime/log.ts";
import { createClaudeCodeRunner } from "../runtime/runners/claude-code.ts";
import {
	TailscaleExposureError,
	TailscaleFunnelForbiddenError,
} from "../runtime/tailscale/index.ts";
import { createApp } from "./app.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { shutdownTelemetry } from "./instrumentation.ts";
import { startServer } from "./start.ts";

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

const { isolation, webDir, port, dataDir, mode } = await readConfig();

const web =
	existsSync(join(webDir, "index.html")) || process.env.PUPA_WEB_DIR
		? { root: webDir }
		: undefined;

const isPortInUse = (error: unknown) =>
	error instanceof Error && "code" in error && error.code === "EADDRINUSE";

const start = async () => {
	const runners = { "claude-code": createClaudeCodeRunner(isolation) };
	if (mode.role === "worker") {
		const worker = await createApp({
			dataDir,
			mode,
			runners,
			log,
		});
		log.info("server.worker_started", { dataDir });
		return worker;
	}
	try {
		return await startServer({
			port,
			dataDir,
			mode,
			...(web === undefined ? {} : { web }),
			runners,
			log,
		});
	} catch (error) {
		if (isPortInUse(error)) {
			return refuseToStart("server.port_in_use", {
				port,
				hint: "Another program is listening on this port. Stop it, or set PORT to a different port.",
			});
		}
		if (
			error instanceof TailscaleExposureError ||
			error instanceof TailscaleFunnelForbiddenError
		) {
			return refuseToStart("server.tailscale_failed", {
				hint: error.message,
			});
		}
		throw error;
	}
};

const server = await start();

const stop = async (signal: NodeJS.Signals) => {
	log.info("server.stopping", { signal });
	await server.close();
	await shutdownTelemetry();
	process.exit(0);
};

process.once("SIGINT", stop);
process.once("SIGTERM", stop);
