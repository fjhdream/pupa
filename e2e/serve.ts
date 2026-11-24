import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { serve } from "@hono/node-server";
import { createApp } from "../src/server/app.ts";
import { createLogger } from "../src/server/log.ts";
import { createScriptedRunner } from "../src/server/runners/scripted.ts";
import type { AgentRunner } from "../src/server/runs.ts";
import { e2e } from "./contract.ts";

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

const scripted = createScriptedRunner({
	steps: [
		{ kind: "note", text: "我先看一下工作目录里有什么。" },
		{ kind: "tool", callId: "e2e-1", tool: "Bash", summary: "ls -la" },
		{ kind: "tool-result", callId: "e2e-1", ok: true },
		{ kind: "tool", callId: "e2e-2", tool: "Write", summary: "hello.txt" },
		{ kind: "tool-result", callId: "e2e-2", ok: true },
		{ kind: "note", text: e2e.scriptedReply },
	],
	reply: e2e.scriptedReply,
	stepDelayMs: e2e.stepDelayMs,
});

const failing: AgentRunner = async ({ signal }, emit) => {
	emit({ kind: "note", text: "我来跑一下构建。" });
	emit({
		kind: "tool",
		callId: "e2e-fail",
		tool: "Bash",
		summary: "pnpm build",
	});
	await delay(e2e.stepDelayMs, undefined, { signal });
	emit({ kind: "tool-result", callId: "e2e-fail", ok: false });
	throw new Error(e2e.failureText);
};

const denied = createScriptedRunner({
	steps: [
		{
			kind: "tool",
			callId: "e2e-denied",
			tool: "Bash",
			summary: "rm -rf build",
		},
		{ kind: "tool-result", callId: "e2e-denied", ok: false },
	],
	reply: e2e.deniedReply,
	stepDelayMs: 0,
});

const requestSection = (prompt: string) =>
	prompt.split("Request to act on:").at(-1) ?? "";

const runnerFor = (request: string): AgentRunner => {
	if (request.includes(e2e.failTrigger)) return failing;
	if (request.includes(e2e.deniedTrigger)) return denied;
	return scripted;
};

const runner: AgentRunner = (request, emit) =>
	runnerFor(requestSection(request.prompt))(request, emit);

const pupa = createApp({
	dataDir,
	runners: { "claude-code": runner },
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
