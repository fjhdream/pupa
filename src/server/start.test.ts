import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DeliveryList, paths } from "../shared/api.ts";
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

const start = (dataDir: string, port = 0) =>
	startServer({
		dataDir,
		port,
		runners: { "claude-code": createScriptedRunner() },
		userName: "Ana Lima",
		log: createLogger(() => {}),
	});

test("serves the API at the URL it resolves with", async (t) => {
	const server = await start(tempDir());
	t.after(() => server.close());

	assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);
	const response = await fetch(`${server.url}${paths.deliveries}`);
	assert.equal(response.status, 200);
	assert.deepEqual(DeliveryList.parse(await response.json()), {
		deliveries: [],
	});
});

test("close stops serving and frees the data directory for the next server", async (t) => {
	const dataDir = tempDir();
	const first = await start(dataDir);
	await Promise.all([first.close(), first.close()]);

	await assert.rejects(fetch(`${first.url}${paths.deliveries}`));
	const second = await start(dataDir);
	t.after(() => second.close());
	const response = await fetch(`${second.url}${paths.deliveries}`);
	assert.equal(response.status, 200);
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

	await assert.rejects(start(dataDir, takenPort), { code: "EADDRINUSE" });

	const retry = await start(dataDir);
	t.after(() => retry.close());
	const response = await fetch(`${retry.url}${paths.deliveries}`);
	assert.equal(response.status, 200);
});

test("a port outside the valid range rejects and frees the data directory", async (t) => {
	const dataDir = tempDir();

	await assert.rejects(start(dataDir, 70000), RangeError);

	const retry = await start(dataDir);
	t.after(() => retry.close());
	assert.equal((await fetch(`${retry.url}${paths.deliveries}`)).status, 200);
});
