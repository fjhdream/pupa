import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { z } from "zod";
import { createLogger } from "../runtime/log.ts";
import { LocalDataInUseError, openLocalDatabase } from "./database.ts";

const tempDirs: string[] = [];
const tempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-local-db-"));
	tempDirs.push(dir);
	return dir;
};
after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const quiet = createLogger(() => {});

const query = async (url: string, text: string) => {
	const client = new pg.Client({ connectionString: url });
	await client.connect();
	try {
		return (await client.query(text)).rows;
	} finally {
		await client.end();
	}
};

const postmasterOf = (dataDir: string) =>
	Number(
		readFileSync(join(dataDir, "postgres", "postmaster.pid"), "utf8").split(
			"\n",
		)[0],
	);

const isAlive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

test("a local database keeps its data across a stop and a reopen, and only this computer reaches it", async () => {
	const dataDir = tempDir();
	const first = await openLocalDatabase({ dataDir, log: quiet });
	try {
		assert.equal(new URL(first.url).hostname, "127.0.0.1");
		assert.equal(
			statSync(join(dataDir, "postgres.password")).mode & 0o777,
			0o600,
		);
		await query(first.url, "CREATE TABLE notes (body text)");
		await query(first.url, "INSERT INTO notes VALUES ('kept')");
		const [listening] = await query(
			first.url,
			"SELECT current_setting('listen_addresses') AS listen, current_setting('unix_socket_directories') AS sockets",
		);
		assert.deepEqual(listening, { listen: "127.0.0.1", sockets: "" });
		const unauthorised = new URL(first.url);
		unauthorised.password = "wrong";
		await assert.rejects(query(unauthorised.href, "SELECT 1"));
	} finally {
		await first.stop();
	}
	await assert.rejects(query(first.url, "SELECT 1"));

	const reopened = await openLocalDatabase({ dataDir, log: quiet });
	try {
		assert.deepEqual(await query(reopened.url, "SELECT body FROM notes"), [
			{ body: "kept" },
		]);
	} finally {
		await reopened.stop();
	}
});

test("a second Pupa may not open a data folder that one is using", async () => {
	const dataDir = tempDir();
	const open = await openLocalDatabase({ dataDir, log: quiet });
	try {
		await assert.rejects(
			openLocalDatabase({ dataDir, log: quiet }),
			LocalDataInUseError,
		);
		assert.deepEqual(await query(open.url, "SELECT 1 AS one"), [{ one: 1 }]);
	} finally {
		await open.stop();
	}
	const next = await openLocalDatabase({ dataDir, log: quiet });
	await next.stop();
});

const crashedOpener = `
import { openLocalDatabase } from ${JSON.stringify(new URL("./database.ts", import.meta.url).href)};
const database = await openLocalDatabase({ dataDir: process.argv[1], log: { info() {}, warn() {}, error() {} } });
process.stdout.write(database.url + "\\n");
setInterval(() => {}, 1000);
`;

test("opening stops the database that a crashed Pupa left running", async () => {
	const dataDir = tempDir();
	const child = spawn(
		process.execPath,
		["--input-type=module", "-e", crashedOpener, dataDir],
		{ stdio: ["ignore", "pipe", "inherit"] },
	);
	let printed = "";
	child.stdout.on("data", (chunk: Buffer) => {
		printed += chunk.toString();
	});
	const until = Date.now() + 30_000;
	while (!printed.includes("\n")) {
		assert.ok(Date.now() < until, "the child never opened its database");
		await sleep(50);
	}
	const leftover = postmasterOf(dataDir);
	child.kill("SIGKILL");
	await once(child, "exit");
	await sleep(200);
	assert.equal(isAlive(leftover), true);
	const parent = execFileSync("ps", ["-o", "ppid=", "-p", String(leftover)], {
		encoding: "utf8",
	}).trim();
	assert.equal(parent, "1");

	const logged: string[] = [];
	const reopened = await openLocalDatabase({
		dataDir,
		log: createLogger((line) => logged.push(line)),
	});
	try {
		assert.equal(isAlive(leftover), false);
		assert.notEqual(postmasterOf(dataDir), leftover);
		assert.deepEqual(await query(reopened.url, "SELECT 1 AS one"), [
			{ one: 1 },
		]);
		const events = logged.map(
			(line) => z.object({ event: z.string() }).parse(JSON.parse(line)).event,
		);
		assert.ok(events.includes("local.database_leftover"));
	} finally {
		await reopened.stop();
		if (isAlive(leftover)) process.kill(leftover, "SIGKILL");
	}
});
