import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createLogger } from "../src/runtime/log.ts";
import { startServer } from "../src/server/start.ts";
import {
	createTestDatabase,
	stopTestPostgres,
} from "../src/server/test-postgres.ts";
import { e2e } from "./contract.ts";
import { scriptedRunners } from "./runners.ts";

const port = Number(process.env.PORT ?? e2e.scriptedPort);
const { values: given } = parseArgs({
	options: {
		"data-dir": { type: "string" },
		"verify-run": { type: "string" },
		"org-signup": { type: "string", default: "open" },
		log: { type: "boolean", default: false },
	},
});
const orgSignupFlag = given["org-signup"];
if (orgSignupFlag !== "open" && orgSignupFlag !== "closed") {
	throw new Error("--org-signup must be open or closed.");
}
const givenDataDir = given["data-dir"];
const dataDir = givenDataDir ?? mkdtempSync(join(tmpdir(), "pupa-e2e-"));

const eventStreams = new Set<{ destroy(): unknown }>();

const databaseUrl = process.env.DATABASE_URL ?? (await createTestDatabase());

const server = await startServer({
	dataDir,
	databaseUrl,
	host: "127.0.0.1",
	publicUrl: undefined,
	orgSignup: orgSignupFlag === "open",
	port,
	runners: scriptedRunners,
	limits: { disconnectGraceMs: 4_000, ownerCommandHoldMs: e2e.ownerHoldMs },
	// pnpm e2e:skew points this at an earlier release's built page.
	web: {
		root:
			process.env.PUPA_E2E_WEB_DIR ??
			fileURLToPath(new URL("../dist/web", import.meta.url)),
	},
	log: given.log ? createLogger() : createLogger(() => {}),
	wrapFetch: (fetch) => (request, env) => {
		const { pathname } = new URL(request.url);
		if (pathname === e2e.dropStreamsPath) {
			for (const stream of eventStreams) stream.destroy();
			eventStreams.clear();
			return new Response(null, { status: 204 });
		}
		if (pathname.endsWith("/events")) {
			const { outgoing } = env;
			eventStreams.add(outgoing);
			outgoing.once("close", () => eventStreams.delete(outgoing));
		}
		return fetch(request, env);
	},
});

// The test cluster runs as its own process. Stop it, or every e2e run leaves
// a postmaster behind.
const stop = async () => {
	await server.close();
	await stopTestPostgres();
	if (givenDataDir === undefined) {
		rmSync(dataDir, { recursive: true, force: true });
	}
	process.exit(0);
};

process.once("SIGINT", stop);
process.once("SIGTERM", stop);
