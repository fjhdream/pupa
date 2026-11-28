import assert from "node:assert/strict";
import { test } from "node:test";
import { loadDesktopConfig } from "./config.ts";

const userData = "/tmp/pupa-fake-profile";

test("runs in local mode with its data under the profile and a free port", () => {
	const config = loadDesktopConfig({}, userData);

	assert.deepEqual(config.mode, { kind: "local" });
	assert.equal(config.dataDir, "/tmp/pupa-fake-profile/data");
	assert.equal(config.port, 0);
});

test("ignores PORT, whether it names a port or not", () => {
	for (const PORT of ["4100", "0", "", "http", "70000"]) {
		assert.equal(loadDesktopConfig({ PORT }, userData).port, 0);
	}
});

test("ignores a shared server's DATABASE_URL, PUPA_HOST and PUPA_PUBLIC_URL, whether they are valid or not", () => {
	for (const [DATABASE_URL, PUPA_HOST, PUPA_PUBLIC_URL] of [
		[
			"postgres://pupa:pupa@127.0.0.1:5432/pupa",
			"0.0.0.0",
			"https://pupa.example.com",
		],
		["mysql://nowhere", "", "not a url"],
	]) {
		const config = loadDesktopConfig(
			{ DATABASE_URL, PUPA_HOST, PUPA_PUBLIC_URL },
			userData,
		);
		assert.deepEqual(config.mode, { kind: "local" });
	}
});

test("serves the page built into the app and ignores PUPA_WEB_DIR", () => {
	for (const PUPA_WEB_DIR of [undefined, "/srv/other-web", ""]) {
		const config = loadDesktopConfig({ PUPA_WEB_DIR }, userData);
		assert.match(config.webDir, /[/\\]dist[/\\]web$/);
		assert.notEqual(config.webDir, "/srv/other-web");
	}
});

test("lets the environment move the data directory, which the agent may not read", () => {
	const config = loadDesktopConfig(
		{ PUPA_DATA_DIR: "/tmp/pupa-elsewhere" },
		userData,
	);

	assert.equal(config.dataDir, "/tmp/pupa-elsewhere");
	assert.deepEqual(config.isolation.denyRead, ["/tmp/pupa-elsewhere"]);
});

test("widens what the agent may read and reach as the environment says", () => {
	const config = loadDesktopConfig(
		{
			PUPA_AGENT_ALLOW_READ: "/opt/shared",
			PUPA_AGENT_ALLOW_DOMAINS: "registry.example.com",
		},
		userData,
	);

	assert.deepEqual(config.isolation.allowRead, ["/opt/shared"]);
	assert.deepEqual(config.isolation.allowDomains, ["registry.example.com"]);
});
