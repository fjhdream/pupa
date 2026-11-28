import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { loadDesktopConfig } from "./config.ts";
import { dataToOpen, rememberChoice, rememberedChoice } from "./data-choice.ts";

const userData = "/tmp/pupa-fake-profile";
const databaseUrl = "postgres://pupa:pupa@127.0.0.1:5432/pupa";

const tempDirs: string[] = [];
after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

test("this computer's data is local mode under the profile, on a free port", () => {
	const { local } = loadDesktopConfig({}, userData);

	assert.deepEqual(local.mode, { kind: "local" });
	assert.equal(local.dataDir, "/tmp/pupa-fake-profile/data");
	assert.equal(local.port, 0);
});

test("with no DATABASE_URL there is no existing database to open", () => {
	for (const env of [{}, { DATABASE_URL: "" }, { DATABASE_URL: "  " }]) {
		assert.equal(loadDesktopConfig(env, userData).database.available, false);
	}
});

test("a DATABASE_URL opens that database for this computer only, on a free port", () => {
	const { database } = loadDesktopConfig(
		{
			DATABASE_URL: databaseUrl,
			PORT: "4100",
			PUPA_HOST: "0.0.0.0",
			PUPA_PUBLIC_URL: "https://pupa.example.com",
		},
		userData,
	);

	assert.ok(database.available);
	assert.deepEqual(database.config.mode, {
		kind: "shared",
		databaseUrl,
		host: "127.0.0.1",
		publicUrl: undefined,
	});
	assert.equal(database.config.port, 0);
	assert.equal(database.config.dataDir, "/tmp/pupa-fake-profile/data");
});

test("a DATABASE_URL that is not a PostgreSQL address leaves this computer's data to open, and says why", () => {
	const { local, database } = loadDesktopConfig(
		{ DATABASE_URL: "mysql://nowhere" },
		userData,
	);

	assert.deepEqual(local.mode, { kind: "local" });
	assert.equal(database.available, false);
	if (!database.available) assert.match(database.reason, /^DATABASE_URL must/);
});

test("ignores PORT, PUPA_HOST and PUPA_PUBLIC_URL for this computer's data, whether they are valid or not", () => {
	for (const [PORT, PUPA_HOST, PUPA_PUBLIC_URL] of [
		["4100", "0.0.0.0", "https://pupa.example.com"],
		["http", "", "not a url"],
	]) {
		const { local } = loadDesktopConfig(
			{ PORT, PUPA_HOST, PUPA_PUBLIC_URL },
			userData,
		);
		assert.deepEqual(local.mode, { kind: "local" });
		assert.equal(local.port, 0);
	}
});

test("serves the page built into the app and ignores PUPA_WEB_DIR", () => {
	for (const PUPA_WEB_DIR of [undefined, "/srv/other-web", ""]) {
		const { local } = loadDesktopConfig({ PUPA_WEB_DIR }, userData);
		assert.match(local.webDir, /[/\\]dist[/\\]web$/);
	}
});

test("lets the environment move the data directory, which the agent may not read", () => {
	const { local } = loadDesktopConfig(
		{ PUPA_DATA_DIR: "/tmp/pupa-elsewhere" },
		userData,
	);

	assert.equal(local.dataDir, "/tmp/pupa-elsewhere");
	assert.deepEqual(local.isolation.denyRead, ["/tmp/pupa-elsewhere"]);
});

test("widens what the agent may read and reach as the environment says", () => {
	const { local } = loadDesktopConfig(
		{
			PUPA_AGENT_ALLOW_READ: "/opt/shared",
			PUPA_AGENT_ALLOW_DOMAINS: "registry.example.com",
		},
		userData,
	);

	assert.deepEqual(local.isolation.allowRead, ["/opt/shared"]);
	assert.deepEqual(local.isolation.allowDomains, ["registry.example.com"]);
});

test("a first launch opens the existing database when there is one, and this computer otherwise", () => {
	assert.deepEqual(dataToOpen(undefined, true), { data: "database" });
	assert.deepEqual(dataToOpen(undefined, false), { data: "this-computer" });
});

test("a remembered pick wins, except the database when there is none to open", () => {
	assert.deepEqual(dataToOpen({ data: "this-computer" }, true), {
		data: "this-computer",
	});
	assert.deepEqual(dataToOpen({ data: "database" }, true), {
		data: "database",
	});
	assert.deepEqual(dataToOpen({ data: "database" }, false), {
		data: "this-computer",
	});
});

test("a remembered service address opens that service even when a database is available", () => {
	assert.deepEqual(
		dataToOpen({ data: "server", serverUrl: "https://pupa.example.com" }, true),
		{ data: "server", serverUrl: "https://pupa.example.com" },
	);
});

test("a pick is remembered in its file, and a missing or damaged file remembers nothing", () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-data-choice-"));
	tempDirs.push(dir);
	const file = join(dir, "data-choice.json");

	assert.equal(rememberedChoice(file), undefined);
	rememberChoice(file, { data: "this-computer" });
	assert.deepEqual(rememberedChoice(file), { data: "this-computer" });
	rememberChoice(file, { data: "database" });
	assert.deepEqual(rememberedChoice(file), { data: "database" });
	rememberChoice(file, {
		data: "server",
		serverUrl: "https://pupa.example.com/room",
	});
	assert.deepEqual(rememberedChoice(file), {
		data: "server",
		serverUrl: "https://pupa.example.com",
	});
	rememberChoice(file, {
		data: "this-computer",
		serverUrl: "https://pupa.example.com",
	});
	assert.deepEqual(rememberedChoice(file), {
		data: "this-computer",
		serverUrl: "https://pupa.example.com",
	});
	writeFileSync(file, "{ not json");
	assert.equal(rememberedChoice(file), undefined);
});

test("an unusable service address in the file opens this computer, not the database", () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-data-choice-"));
	tempDirs.push(dir);
	const file = join(dir, "data-choice.json");
	writeFileSync(
		file,
		`${JSON.stringify({ data: "server", serverUrl: "postgres://pupa:pupa@db/pupa" })}\n`,
	);

	const remembered = rememberedChoice(file);
	assert.deepEqual(remembered, { data: "this-computer" });
	assert.deepEqual(dataToOpen(remembered, true), { data: "this-computer" });
});
