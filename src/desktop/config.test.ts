import assert from "node:assert/strict";
import { test } from "node:test";
import { loadDesktopConfig } from "./config.ts";

const userData = "/tmp/pupa-fake-profile";

test("keeps its data under the profile and asks for a free port", () => {
	const config = loadDesktopConfig({}, userData);

	assert.equal(config.dataDir, "/tmp/pupa-fake-profile/data");
	assert.equal(config.port, 0);
});

test("ignores PORT, whether it names a port or not", () => {
	for (const PORT of ["4100", "0", "", "http", "70000"]) {
		assert.equal(loadDesktopConfig({ PORT }, userData).port, 0);
	}
});

test("lets the environment move the data directory and name the user", () => {
	const config = loadDesktopConfig(
		{ PUPA_DATA_DIR: "/tmp/pupa-elsewhere", PUPA_USER_NAME: " Ana Lima " },
		userData,
	);

	assert.equal(config.dataDir, "/tmp/pupa-elsewhere");
	assert.equal(config.userName, "Ana Lima");
});
