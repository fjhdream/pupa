import assert from "node:assert/strict";
import { userInfo } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { loadConfig } from "./config.ts";

const defaults = { port: 8787, dataDir: "./data" };

test("uses the host's defaults when the environment sets nothing", () => {
	assert.deepEqual(loadConfig({}, defaults), {
		port: 8787,
		dataDir: resolve("./data"),
		userName: userInfo().username,
	});
	assert.equal(
		loadConfig({}, { port: 0, dataDir: "/tmp/pupa-user-data/data" }).port,
		0,
	);
});

test("lets the environment override every default", () => {
	assert.deepEqual(
		loadConfig(
			{
				PORT: "4100",
				PUPA_DATA_DIR: "/tmp/pupa-elsewhere",
				PUPA_USER_NAME: " Ana Lima ",
			},
			{ port: 0, dataDir: "/tmp/pupa-user-data/data" },
		),
		{ port: 4100, dataDir: "/tmp/pupa-elsewhere", userName: "Ana Lima" },
	);
});

test("rejects a port the environment sets out of range", () => {
	assert.throws(() => loadConfig({ PORT: "70000" }, defaults));
	assert.throws(() => loadConfig({ PORT: "http" }, defaults));
});
