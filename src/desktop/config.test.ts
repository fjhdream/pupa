import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { loadDesktopConfig } from "./config.ts";
import {
	asksForServerAddress,
	dataToOpen,
	rememberChoice,
	rememberedChoice,
	startupChoice,
} from "./data-choice.ts";

const userData = "/tmp/pupa-fake-profile";
const databaseUrl = "postgres://pupa:pupa@127.0.0.1:5432/pupa";

const tempDirs: string[] = [];
after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

test("this computer's data is local mode under the profile, on a free port", () => {
	const local = loadDesktopConfig({}, userData);

	assert.deepEqual(local.mode, { kind: "local" });
	assert.equal(local.dataDir, "/tmp/pupa-fake-profile/data");
	assert.equal(local.port, 0);
});

test("DATABASE_URL does not open a database from the desktop", () => {
	const config = loadDesktopConfig(
		{
			DATABASE_URL: databaseUrl,
			PORT: "4100",
			PUPA_HOST: "0.0.0.0",
			PUPA_PUBLIC_URL: "https://pupa.example.com",
		},
		userData,
	);

	assert.deepEqual(config.mode, { kind: "local" });
	assert.equal(config.port, 0);
});

test("a DATABASE_URL that is not a PostgreSQL address still leaves this computer's data", () => {
	const config = loadDesktopConfig(
		{ DATABASE_URL: "mysql://nowhere" },
		userData,
	);

	assert.deepEqual(config.mode, { kind: "local" });
});

test("ignores PORT, PUPA_HOST and PUPA_PUBLIC_URL for this computer's data, whether they are valid or not", () => {
	for (const [PORT, PUPA_HOST, PUPA_PUBLIC_URL] of [
		["4100", "0.0.0.0", "https://pupa.example.com"],
		["http", "", "not a url"],
	]) {
		const local = loadDesktopConfig(
			{
				PORT,
				PUPA_HOST,
				PUPA_PUBLIC_URL,
				PUPA_ROLE: "worker",
				PUPA_S3_ENDPOINT: "http://127.0.0.1:9000",
				PUPA_S3_BUCKET: "pupa",
			},
			userData,
		);
		assert.deepEqual(local.mode, { kind: "local" });
		assert.equal(local.port, 0);
	}
});

test("serves the page built into the app and ignores PUPA_WEB_DIR", () => {
	for (const PUPA_WEB_DIR of [undefined, "/srv/other-web", ""]) {
		const local = loadDesktopConfig({ PUPA_WEB_DIR }, userData);
		assert.match(local.webDir, /[/\\]dist[/\\]web$/);
	}
});

test("lets the environment move the data directory, which the agent may not read", () => {
	const local = loadDesktopConfig(
		{ PUPA_DATA_DIR: "/tmp/pupa-elsewhere" },
		userData,
	);

	assert.equal(local.dataDir, "/tmp/pupa-elsewhere");
	assert.deepEqual(local.isolation.denyRead, ["/tmp/pupa-elsewhere"]);
});

test("widens what the agent may read and reach as the environment says", () => {
	const local = loadDesktopConfig(
		{
			PUPA_AGENT_ALLOW_READ: "/opt/shared",
			PUPA_AGENT_ALLOW_DOMAINS: "registry.example.com",
		},
		userData,
	);

	assert.deepEqual(local.isolation.allowRead, ["/opt/shared"]);
	assert.deepEqual(local.isolation.allowDomains, ["registry.example.com"]);
});

test("opening with nothing remembered uses this computer", () => {
	assert.deepEqual(dataToOpen(undefined), { data: "this-computer" });
	assert.equal(asksForServerAddress(undefined), false);
	assert.equal(asksForServerAddress(undefined, { DATABASE_URL: " " }), false);
});

test("a first launch with no saved choice asks for offline or online", () => {
	assert.deepEqual(startupChoice(undefined, {}), { kind: "ask-mode" });
	assert.deepEqual(startupChoice(undefined, { DATABASE_URL: " " }), {
		kind: "ask-mode",
	});
	assert.deepEqual(startupChoice(undefined, {}, false), { kind: "ask-mode" });
});

test("an existing local database and no saved choice opens this computer", () => {
	assert.deepEqual(startupChoice(undefined, {}, true), {
		kind: "open",
		choice: { data: "this-computer" },
	});
	assert.deepEqual(
		startupChoice(undefined, { DATABASE_URL: databaseUrl }, true),
		{ kind: "ask-address", current: undefined },
	);
});

test("a dismissed choice asks again even after this computer created a database", () => {
	assert.deepEqual(startupChoice(undefined, {}, true, true), {
		kind: "ask-mode",
	});
});

test("a previously saved service address is not replaced by the cloud default", () => {
	assert.deepEqual(
		startupChoice({ data: "server", serverUrl: "https://pupa-ai.com" }, {}),
		{
			kind: "open",
			choice: { data: "server", serverUrl: "https://pupa-ai.com" },
		},
	);
});

test("a saved choice opens that choice and does not ask for a mode", () => {
	assert.deepEqual(startupChoice({ data: "this-computer" }, {}), {
		kind: "open",
		choice: { data: "this-computer" },
	});
	assert.deepEqual(
		startupChoice(
			{ data: "this-computer", serverUrl: "https://pupa.example.com" },
			{},
		),
		{ kind: "open", choice: { data: "this-computer" } },
	);
	assert.deepEqual(
		startupChoice(
			{ data: "server", serverUrl: "https://pupa.example.com" },
			{},
		),
		{
			kind: "open",
			choice: { data: "server", serverUrl: "https://pupa.example.com" },
		},
	);
});

test("a leftover database still asks for an address, not for a mode", () => {
	assert.deepEqual(startupChoice(undefined, { DATABASE_URL: databaseUrl }), {
		kind: "ask-address",
		current: undefined,
	});
	assert.deepEqual(startupChoice({ data: "database" }, {}), {
		kind: "ask-address",
		current: undefined,
	});
	assert.deepEqual(
		startupChoice(
			{ data: "database", serverUrl: "https://pupa.example.com" },
			{},
		),
		{ kind: "ask-address", current: "https://pupa.example.com" },
	);
});

test("a leftover DATABASE_URL with no remembered choice asks for a service address", () => {
	const env = { DATABASE_URL: databaseUrl };
	assert.equal(asksForServerAddress(undefined, env), true);
	assert.equal(asksForServerAddress({ data: "this-computer" }, env), false);
	assert.equal(
		asksForServerAddress(
			{ data: "server", serverUrl: "https://pupa.example.com" },
			env,
		),
		false,
	);
});

test("a remembered service address opens that service", () => {
	assert.deepEqual(
		dataToOpen({ data: "server", serverUrl: "https://pupa.example.com" }),
		{ data: "server", serverUrl: "https://pupa.example.com" },
	);
});

test("a remembered database choice asks for a service address and does not name a database to open", () => {
	const remembered = { data: "database" as const };
	assert.equal(asksForServerAddress(remembered), true);
	assert.deepEqual(dataToOpen(remembered), { data: "this-computer" });
});

test("a database choice with a cached service address still asks before that address opens", () => {
	const remembered = {
		data: "database" as const,
		serverUrl: "https://pupa.example.com",
	};
	assert.equal(asksForServerAddress(remembered), true);
	assert.equal(asksForServerAddress(remembered, { DATABASE_URL: "" }), true);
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
	assert.equal(asksForServerAddress(rememberedChoice(file)), true);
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
	assert.deepEqual(dataToOpen(remembered), { data: "this-computer" });
});
