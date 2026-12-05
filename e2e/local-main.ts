// Runs Pupa in local mode with scripted agents in a fresh data folder, and
// prints its address and entry link as one JSON line for e2e/local.spec.ts.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readyReport } from "../packages/contract/src/programs.ts";
import { namesOfThisComputer, startLocal } from "../src/local/start.ts";
import { createLogger } from "../src/runtime/log.ts";
import { localRunners } from "./runners.ts";

const dataDir = mkdtempSync(join(tmpdir(), "pupa-e2e-local-"));

const pupa = await startLocal({
	dataDir,
	webDir: fileURLToPath(new URL("../dist/web", import.meta.url)),
	port: 0,
	runners: localRunners,
	probe: async () => readyReport(),
	workspacesRoot: join(dataDir, "machine-workspaces"),
	...namesOfThisComputer(),
	log: createLogger(),
}).catch((error: unknown) => {
	rmSync(dataDir, { recursive: true, force: true });
	throw error;
});

process.stdout.write(
	`${JSON.stringify({ url: pupa.url, entryUrl: pupa.entryUrl, dataDir })}\n`,
);

const stop = async () => {
	await pupa.close();
	rmSync(dataDir, { recursive: true, force: true });
	process.exit(0);
};

process.once("SIGINT", stop);
process.once("SIGTERM", stop);
