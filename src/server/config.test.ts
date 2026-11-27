import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { loadConfig } from "./config.ts";

const defaults = { port: 8787, dataDir: "./data", webDir: "./dist/web" };
const databaseUrl = "postgres://pupa:pupa@127.0.0.1:5432/pupa";

test("uses the host's defaults when the environment sets nothing but the database", () => {
	assert.deepEqual(loadConfig({ DATABASE_URL: databaseUrl }, defaults), {
		port: 8787,
		dataDir: resolve("./data"),
		webDir: resolve("./dist/web"),
		databaseUrl,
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
		loadConfig(
			{ DATABASE_URL: databaseUrl },
			{ port: 0, dataDir: "/tmp/pupa-user-data/data", webDir: "/tmp/pupa-web" },
		).port,
		0,
	);
});

test("lets the environment override every default", () => {
	assert.deepEqual(
		loadConfig(
			{
				PORT: "4100",
				DATABASE_URL: "postgresql://pupa:secret@db.example.com:5432/pupa",
				PUPA_DATA_DIR: "/tmp/pupa-elsewhere",
				PUPA_WEB_DIR: "/srv/pupa-web",
				PUPA_HOST: "0.0.0.0",
				PUPA_PUBLIC_URL: "https://pupa.example.com",
				PUPA_AGENT_ALLOW_READ: "/opt/shared, ~/notes",
				PUPA_AGENT_ALLOW_DOMAINS: "registry.example.com,*.Example.org",
				PUPA_AGENT_ALLOW_ENV: "NPM_TOKEN, DATABASE_URL",
			},
			{ port: 0, dataDir: "/tmp/pupa-user-data/data", webDir: "/tmp/pupa-web" },
		),
		{
			port: 4100,
			dataDir: "/tmp/pupa-elsewhere",
			webDir: "/srv/pupa-web",
			databaseUrl: "postgresql://pupa:secret@db.example.com:5432/pupa",
			host: "0.0.0.0",
			publicUrl: new URL("https://pupa.example.com"),
			isolation: {
				denyRead: ["/tmp/pupa-elsewhere"],
				allowRead: ["/opt/shared", join(homedir(), "notes")],
				allowDomains: ["registry.example.com", "*.example.org"],
				allowEnv: ["NPM_TOKEN", "DATABASE_URL"],
			},
		},
	);
});

test("rejects an environment variable that runs code before the sandbox", () => {
	assert.throws(
		() =>
			loadConfig(
				{ DATABASE_URL: databaseUrl, PUPA_AGENT_ALLOW_ENV: "NODE_OPTIONS" },
				defaults,
			),
		{
			name: "ConfigError",
			message:
				"PUPA_AGENT_ALLOW_ENV must be names of environment variables, separated by commas, and not NODE_OPTIONS, NODE_PATH, LD_PRELOAD, or a dynamic-loader variable.",
		},
	);
	assert.throws(() =>
		loadConfig(
			{ DATABASE_URL: databaseUrl, PUPA_AGENT_ALLOW_ENV: "LD_PRELOAD" },
			defaults,
		),
	);
});

test("rejects a port the environment sets out of range", () => {
	assert.throws(() =>
		loadConfig({ DATABASE_URL: databaseUrl, PORT: "70000" }, defaults),
	);
	assert.throws(() =>
		loadConfig({ DATABASE_URL: databaseUrl, PORT: "http" }, defaults),
	);
});

test("rejects a missing or non-postgres DATABASE_URL", () => {
	assert.throws(() => loadConfig({}, defaults), {
		name: "ConfigError",
		message: "DATABASE_URL must be a postgres:// or postgresql:// URL.",
	});
	assert.throws(() =>
		loadConfig({ DATABASE_URL: "mysql://localhost/pupa" }, defaults),
	);
	assert.throws(() => loadConfig({ DATABASE_URL: "" }, defaults));
});

test("rejects a public URL that is not http or https, and a relative path to read", () => {
	assert.throws(() =>
		loadConfig(
			{ DATABASE_URL: databaseUrl, PUPA_PUBLIC_URL: "ftp://pupa.example.com" },
			defaults,
		),
	);
	assert.throws(() =>
		loadConfig(
			{ DATABASE_URL: databaseUrl, PUPA_AGENT_ALLOW_READ: "relative/dir" },
			defaults,
		),
	);
});

test("says which variable it rejects and what that variable must be", () => {
	assert.throws(
		() => loadConfig({ DATABASE_URL: databaseUrl, PORT: "http" }, defaults),
		{
			name: "ConfigError",
			message: "PORT must be a whole number from 1 to 65535.",
		},
	);
	assert.throws(
		() =>
			loadConfig(
				{
					DATABASE_URL: databaseUrl,
					PORT: "0",
					PUPA_AGENT_ALLOW_ENV: "NOT-A-NAME",
				},
				defaults,
			),
		{
			name: "ConfigError",
			message:
				"PORT must be a whole number from 1 to 65535. PUPA_AGENT_ALLOW_ENV must be names of environment variables, separated by commas, and not NODE_OPTIONS, NODE_PATH, LD_PRELOAD, or a dynamic-loader variable.",
		},
	);
});
