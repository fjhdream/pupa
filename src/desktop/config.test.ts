import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { loadDesktopConfig } from "./config.ts";
import {
	asksForServerAddress,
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

test("uses the profile data dir and bundled web dir, ignoring server-only env vars", () => {
	for (const [PORT, PUPA_HOST, PUPA_PUBLIC_URL, DATABASE_URL] of [
		["4100", "0.0.0.0", "https://pupa.example.com", databaseUrl],
		["http", "", "not a url", "mysql://nowhere"],
	]) {
		const config = loadDesktopConfig(
			{
				PORT,
				PUPA_HOST,
				PUPA_PUBLIC_URL,
				DATABASE_URL,
				PUPA_ROLE: "worker",
				PUPA_S3_ENDPOINT: "http://127.0.0.1:9000",
				PUPA_S3_BUCKET: "pupa",
				PUPA_WEB_DIR: "/srv/other-web",
			},
			userData,
		);
		assert.equal(config.dataDir, "/tmp/pupa-fake-profile/data");
		assert.match(config.webDir, /[/\\]dist[/\\]web$/);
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

test("a first launch with no saved choice asks for online or Tailnet", () => {
	assert.deepEqual(startupChoice(undefined, {}), { kind: "ask-mode" });
	assert.deepEqual(startupChoice(undefined, { DATABASE_URL: " " }), {
		kind: "ask-mode",
	});
	assert.equal(asksForServerAddress(undefined), false);
	assert.equal(asksForServerAddress(undefined, { DATABASE_URL: " " }), false);
});

test("a legacy this-computer choice prompts for a server mode instead of failing", () => {
	assert.deepEqual(startupChoice({ data: "this-computer" }, {}), {
		kind: "ask-mode",
	});
	assert.deepEqual(
		startupChoice(
			{ data: "this-computer", serverUrl: "https://pupa.example.com" },
			{},
		),
		{ kind: "ask-mode" },
	);
});

test("a previously saved service address opens directly unless askAgain is set", () => {
	assert.deepEqual(startupChoice({ data: "tailnet" }, {}), {
		kind: "open",
		choice: { data: "tailnet" },
	});
	assert.deepEqual(startupChoice({ data: "tailnet" }, {}, true), {
		kind: "ask-mode",
	});
	assert.deepEqual(
		startupChoice({ data: "server", serverUrl: "https://pupa-ai.com" }, {}),
		{
			kind: "open",
			choice: { data: "server", serverUrl: "https://pupa-ai.com" },
		},
	);
	assert.deepEqual(
		startupChoice(
			{ data: "server", serverUrl: "https://pupa-ai.com" },
			{},
			true,
		),
		{ kind: "ask-mode" },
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
	assert.equal(
		asksForServerAddress(undefined, { DATABASE_URL: databaseUrl }),
		true,
	);
	assert.equal(
		asksForServerAddress(
			{ data: "server", serverUrl: "https://pupa.example.com" },
			{ DATABASE_URL: databaseUrl },
		),
		false,
	);
});

test("a pick is remembered in its file, and legacy or damaged files are handled safely", () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-data-choice-"));
	tempDirs.push(dir);
	const file = join(dir, "data-choice.json");

	assert.equal(rememberedChoice(file), undefined);
	rememberChoice(file, {
		data: "server",
		serverUrl: "https://pupa.example.com/room",
	});
	assert.deepEqual(rememberedChoice(file), {
		data: "server",
		serverUrl: "https://pupa.example.com",
	});
	rememberChoice(file, { data: "tailnet" });
	assert.deepEqual(rememberedChoice(file), { data: "tailnet" });
	writeFileSync(file, `${JSON.stringify({ data: "this-computer" })}\n`);
	assert.deepEqual(rememberedChoice(file), { data: "this-computer" });
	writeFileSync(file, `${JSON.stringify({ data: "database" })}\n`);
	assert.deepEqual(rememberedChoice(file), { data: "database" });
	writeFileSync(
		file,
		`${JSON.stringify({ data: "server", serverUrl: "postgres://pupa:pupa@db/pupa" })}\n`,
	);
	assert.equal(rememberedChoice(file), undefined);
	writeFileSync(file, "{ not json");
	assert.equal(rememberedChoice(file), undefined);
});
