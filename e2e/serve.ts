import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { serve } from "@hono/node-server";
import { createApp } from "../src/server/app.ts";
import { createLogger } from "../src/server/log.ts";
import { e2e } from "./contract.ts";
import { scriptedRunners } from "./runners.ts";

const port = Number(process.env.PORT ?? e2e.scriptedPort);
const { values: given } = parseArgs({
	options: {
		"data-dir": { type: "string" },
		"verify-run": { type: "string" },
		log: { type: "boolean", default: false },
	},
});
const givenDataDir = given["data-dir"];
const dataDir = givenDataDir ?? mkdtempSync(join(tmpdir(), "pupa-e2e-"));

const pupa = createApp({
	dataDir,
	runners: scriptedRunners,
	userName: "Operator",
	log: given.log ? createLogger() : createLogger(() => {}),
});

const eventStreams = new Set<{ destroy(): unknown }>();

const server = serve({
	hostname: "127.0.0.1",
	port,
	fetch: (request, env) => {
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
		return pupa.app.fetch(request, env);
	},
});

const stop = async () => {
	server.close();
	if ("closeAllConnections" in server) server.closeAllConnections();
	await pupa.close();
	if (givenDataDir === undefined) {
		rmSync(dataDir, { recursive: true, force: true });
	}
	process.exit(0);
};

process.once("SIGINT", stop);
process.once("SIGTERM", stop);
