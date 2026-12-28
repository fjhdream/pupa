import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { residentDir } from "../machine/resident.ts";
import { savedTokenDir } from "../machine/saved-token.ts";
import { loadDesktopConfig, saveServerAddress } from "./config.ts";

const userData = "/tmp/pupa-fake-profile";
const protectedDirs = [userData, savedTokenDir(), residentDir()];
const databaseUrl = "postgres://pupa:pupa@127.0.0.1:5432/pupa";

const tempDirs: string[] = [];
after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

test("protects the profile, uses the bundled web UI and ignores server settings", () => {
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
		assert.deepEqual(config.isolation.denyRead, protectedDirs);
		assert.deepEqual(config.server, {
			ok: true,
			origin: "https://app.pupa-ai.com",
			unencrypted: false,
		});
		assert.match(config.webDir, /[/\\]dist[/\\]web$/);
	}
});

test("protects an old external data directory as well as the profile", () => {
	const config = loadDesktopConfig(
		{ PUPA_DATA_DIR: "/tmp/pupa-elsewhere" },
		userData,
	);

	assert.deepEqual(config.isolation.denyRead, [
		...protectedDirs,
		"/tmp/pupa-elsewhere",
	]);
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

test("a profile keeps its server address across upgrades without rewriting old preferences", () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-server-"));
	tempDirs.push(dir);
	const file = join(dir, "data-choice.json");
	const origin = "https://pupa.example.com";
	function read() {
		return loadDesktopConfig({ DATABASE_URL: databaseUrl }, dir).server;
	}
	for (const data of ["server", "database", "this-computer"]) {
		const saved = JSON.stringify({ data, serverUrl: `${origin}/room` });
		writeFileSync(file, saved);
		assert.deepEqual(read(), { ok: true, origin, unencrypted: false });
		assert.equal(readFileSync(file, "utf8"), saved);
	}

	writeFileSync(file, JSON.stringify({ data: "this-computer" }));
	assert.deepEqual(read(), {
		ok: true,
		origin: "https://app.pupa-ai.com",
		unencrypted: false,
	});

	saveServerAddress(dir, origin);
	assert.deepEqual(read(), { ok: true, origin, unencrypted: false });
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
		serverUrl: origin,
	});
});

test("a damaged preference or invalid server URL needs correction before connecting", () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-invalid-server-"));
	tempDirs.push(dir);
	const file = join(dir, "data-choice.json");
	for (const saved of [
		"{",
		"null",
		JSON.stringify({ serverUrl: 42 }),
		JSON.stringify({ serverUrl: databaseUrl }),
		JSON.stringify({ serverUrl: "https://user:secret@pupa.example.com" }),
	]) {
		writeFileSync(file, saved);
		assert.equal(loadDesktopConfig({}, dir).server.ok, false);
		assert.equal(readFileSync(file, "utf8"), saved);
	}
});
