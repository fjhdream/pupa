import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { z } from "zod";
import { paths, Session } from "../shared/api.ts";
import { createLogger } from "./log.ts";
import { createScriptedRunner } from "./runners/scripted.ts";
import { startServer } from "./start.ts";
import { DatabaseInUseError } from "./store.ts";

const tempDirs: string[] = [];
const tempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-start-test-"));
	tempDirs.push(dir);
	return dir;
};
after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const LogEntry = z.looseObject({ event: z.string() });

const start = (
	dataDir: string,
	{
		port = 0,
		host,
		publicUrl,
		logged = [],
	}: {
		port?: number;
		host?: string;
		publicUrl?: URL;
		logged?: z.infer<typeof LogEntry>[];
	} = {},
) =>
	startServer({
		dataDir,
		port,
		host,
		publicUrl,
		runners: { "claude-code": createScriptedRunner() },
		log: createLogger((line) => logged.push(LogEntry.parse(JSON.parse(line)))),
	});

const sessionAt = async (url: string) => {
	const response = await fetch(`${url}${paths.session}`);
	assert.equal(response.status, 200);
	return Session.parse(await response.json());
};

test("serves the API at the URL it resolves with", async (t) => {
	const server = await start(tempDir());
	t.after(() => server.close());

	assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);
	assert.deepEqual(await sessionAt(server.url), {
		state: "setup",
		needsCode: false,
	});
});

test("listens on the host it is given", async (t) => {
	const server = await start(tempDir(), { host: "localhost" });
	t.after(() => server.close());

	assert.match(server.url, /^http:\/\/localhost:\d+$/);
	assert.equal((await sessionAt(server.url)).state, "setup");
});

test("with a public URL, the log names that URL and gives the setup code the first page asks for", async (t) => {
	const logged: z.infer<typeof LogEntry>[] = [];
	const publicUrl = new URL("https://pupa.example.com/");
	const server = await start(tempDir(), { publicUrl, logged });
	t.after(() => server.close());

	assert.deepEqual(await sessionAt(server.url), {
		state: "setup",
		needsCode: true,
	});
	const events = logged.map((entry) => entry.event);
	assert.ok(events.includes("server.setup_code"));
	assert.deepEqual(
		logged.find((entry) => entry.event === "server.listening")?.url,
		publicUrl.href,
	);
});

test("close stops serving and frees the data directory for the next server", async (t) => {
	const dataDir = tempDir();
	const first = await start(dataDir);
	await Promise.all([first.close(), first.close()]);

	await assert.rejects(fetch(`${first.url}${paths.session}`));
	const second = await start(dataDir);
	t.after(() => second.close());
	assert.equal((await sessionAt(second.url)).state, "setup");
});

test("a data directory in use rejects with DatabaseInUseError", async (t) => {
	const dataDir = tempDir();
	const first = await start(dataDir);
	t.after(() => first.close());

	await assert.rejects(start(dataDir), DatabaseInUseError);
});

test("a taken port rejects and frees the data directory", async (t) => {
	const holder = await start(tempDir());
	t.after(() => holder.close());
	const takenPort = Number(new URL(holder.url).port);
	const dataDir = tempDir();

	await assert.rejects(start(dataDir, { port: takenPort }), {
		code: "EADDRINUSE",
	});

	const retry = await start(dataDir);
	t.after(() => retry.close());
	assert.equal((await sessionAt(retry.url)).state, "setup");
});

test("a port outside the valid range rejects and frees the data directory", async (t) => {
	const dataDir = tempDir();

	await assert.rejects(start(dataDir, { port: 70000 }), RangeError);

	const retry = await start(dataDir);
	t.after(() => retry.close());
	assert.equal((await sessionAt(retry.url)).state, "setup");
});
