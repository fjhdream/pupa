import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { loadConfig } from "./config.ts";

const defaults = { port: 8787, dataDir: "./data" };

test("uses the host's defaults when the environment sets nothing", () => {
	assert.deepEqual(loadConfig({}, defaults), {
		port: 8787,
		dataDir: resolve("./data"),
		host: "127.0.0.1",
		publicUrl: undefined,
		isolation: {
			denyRead: [resolve("./data")],
			allowRead: [],
			allowDomains: [],
			allowEnv: [],
		},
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
				PUPA_HOST: "0.0.0.0",
				PUPA_PUBLIC_URL: "https://pupa.example.com",
				PUPA_AGENT_ALLOW_READ: "/opt/shared, ~/notes",
				PUPA_AGENT_ALLOW_DOMAINS: "registry.example.com,*.Example.org",
				PUPA_AGENT_ALLOW_ENV: "NODE_OPTIONS, DATABASE_URL",
			},
			{ port: 0, dataDir: "/tmp/pupa-user-data/data" },
		),
		{
			port: 4100,
			dataDir: "/tmp/pupa-elsewhere",
			host: "0.0.0.0",
			publicUrl: new URL("https://pupa.example.com"),
			isolation: {
				denyRead: ["/tmp/pupa-elsewhere"],
				allowRead: ["/opt/shared", join(homedir(), "notes")],
				allowDomains: ["registry.example.com", "*.example.org"],
				allowEnv: ["NODE_OPTIONS", "DATABASE_URL"],
			},
		},
	);
});

test("rejects a port the environment sets out of range", () => {
	assert.throws(() => loadConfig({ PORT: "70000" }, defaults));
	assert.throws(() => loadConfig({ PORT: "http" }, defaults));
});

test("rejects a public URL that is not http or https, and a relative path to read", () => {
	assert.throws(() =>
		loadConfig({ PUPA_PUBLIC_URL: "ftp://pupa.example.com" }, defaults),
	);
	assert.throws(() =>
		loadConfig({ PUPA_AGENT_ALLOW_READ: "relative/dir" }, defaults),
	);
});

test("says which variable it rejects and what that variable must be", () => {
	assert.throws(() => loadConfig({ PORT: "http" }, defaults), {
		name: "ConfigError",
		message: "PORT must be a whole number from 1 to 65535.",
	});
	assert.throws(
		() =>
			loadConfig({ PORT: "0", PUPA_AGENT_ALLOW_ENV: "NOT-A-NAME" }, defaults),
		{
			name: "ConfigError",
			message:
				"PORT must be a whole number from 1 to 65535. PUPA_AGENT_ALLOW_ENV must be names of environment variables, separated by commas.",
		},
	);
});
