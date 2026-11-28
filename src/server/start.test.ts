import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import pg from "pg";
import { z } from "zod";
import { paths, Session } from "../../packages/contract/src/web-api.ts";
import { createLogger } from "../runtime/log.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import { startServer } from "./start.ts";
import { DatabaseInUseError, DatabaseLockLostError } from "./store.ts";
import { databaseName, openPostgresStore } from "./store-postgres.ts";
import { createTestDatabase, testAdminUrl } from "./test-postgres.ts";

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

const start = async (
	dataDir: string,
	{
		databaseUrl = createTestDatabase(),
		port = 0,
		host = "127.0.0.1",
		publicUrl,
		logged = [],
	}: {
		databaseUrl?: string | Promise<string>;
		port?: number;
		host?: string;
		publicUrl?: URL;
		logged?: z.infer<typeof LogEntry>[];
	} = {},
) =>
	startServer({
		dataDir,
		port,
		mode: { kind: "shared", databaseUrl: await databaseUrl, host, publicUrl },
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

test("close stops serving and frees the database for the next server", async (t) => {
	const databaseUrl = await createTestDatabase();
	const first = await start(tempDir(), { databaseUrl });
	await Promise.all([first.close(), first.close()]);

	await assert.rejects(fetch(`${first.url}${paths.session}`));
	const second = await start(tempDir(), { databaseUrl });
	t.after(() => second.close());
	assert.equal((await sessionAt(second.url)).state, "setup");
});

test("a database in use rejects with DatabaseInUseError", async (t) => {
	const databaseUrl = await createTestDatabase();
	const first = await start(tempDir(), { databaseUrl });
	t.after(() => first.close());

	await assert.rejects(start(tempDir(), { databaseUrl }), DatabaseInUseError);
});

test("a taken port rejects and frees the database", async (t) => {
	const holder = await start(tempDir());
	t.after(() => holder.close());
	const takenPort = Number(new URL(holder.url).port);
	const databaseUrl = await createTestDatabase();

	await assert.rejects(start(tempDir(), { databaseUrl, port: takenPort }), {
		code: "EADDRINUSE",
	});

	const retry = await start(tempDir(), { databaseUrl });
	t.after(() => retry.close());
	assert.equal((await sessionAt(retry.url)).state, "setup");
});

test("a port outside the valid range rejects and frees the database", async (t) => {
	const databaseUrl = await createTestDatabase();

	await assert.rejects(
		start(tempDir(), { databaseUrl, port: 70000 }),
		RangeError,
	);

	const retry = await start(tempDir(), { databaseUrl });
	t.after(() => retry.close());
	assert.equal((await sessionAt(retry.url)).state, "setup");
});

const terminateLock = async (databaseUrl: string) => {
	const admin = new pg.Client({ connectionString: await testAdminUrl() });
	await admin.connect();
	try {
		await admin.query(
			"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND application_name = 'pupa-lock'",
			[databaseName(databaseUrl)],
		);
	} finally {
		await admin.end();
	}
};

test("losing the advisory lock refuses later reads and stops the server", async (t) => {
	const databaseUrl = await createTestDatabase();
	let lost = false;
	const store = await openPostgresStore(databaseUrl, {
		onLockLost: () => {
			lost = true;
		},
	});
	t.after(() => store.close());
	await terminateLock(databaseUrl);
	const reported = Date.now() + 5000;
	while (!lost) {
		assert.ok(Date.now() < reported, "the lock loss was not reported");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	await assert.rejects(store.hasUsers(), DatabaseLockLostError);

	const serving = await createTestDatabase();
	const server = await start(tempDir(), { databaseUrl: serving });
	t.after(() => server.close());
	await terminateLock(serving);
	const stopped = Date.now() + 5000;
	let down = false;
	while (!down) {
		assert.ok(Date.now() < stopped, "the server kept answering");
		try {
			await fetch(`${server.url}${paths.session}`);
		} catch {
			down = true;
		}
		if (!down) await new Promise((resolve) => setTimeout(resolve, 20));
	}
});
