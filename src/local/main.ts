import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "../runtime/log.ts";
import { createAntigravityRunner } from "../runtime/runners/antigravity.ts";
import { createClaudeCodeRunner } from "../runtime/runners/claude-code.ts";
import { createCodexRunner } from "../runtime/runners/codex.ts";
import { createCursorRunner } from "../runtime/runners/cursor.ts";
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

const { isolation, webDir, dataDir, port } = await readConfig();

const isPortInUse = (error: unknown) =>
	error instanceof Error && "code" in error && error.code === "EADDRINUSE";

const start = async () => {
	try {
		return await startLocal({
			dataDir,
			webDir,
			port,
			runners: {
				"claude-code": createClaudeCodeRunner(isolation),
				codex: createCodexRunner(),
				cursor: createCursorRunner(),
				antigravity: createAntigravityRunner(),
			},
			workspacesRoot: join(dataDir, "machine-workspaces"),
			...namesOfThisComputer(),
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
		throw error;
	}
};

const pupa = await start();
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
