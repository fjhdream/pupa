import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, test } from "node:test";
import { Hono } from "hono";
import { z } from "zod";
import { connectScriptPath } from "../../packages/contract/src/connect.ts";
import { connectRoutes } from "./connect-script.ts";

const dirs: string[] = [];
after(() => {
	for (const dir of dirs) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function tempDir() {
	const dir = mkdtempSync(join(realpathSync(tmpdir()), "pupa-connect-"));
	dirs.push(dir);
	return dir;
}

async function servedScript(publicUrl?: string) {
	const app = new Hono();
	connectRoutes(app, publicUrl === undefined ? undefined : new URL(publicUrl));
	const response = await app.request(connectScriptPath, {
		headers: { host: "127.0.0.1:8787" },
	});
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("cache-control"), "no-store");
	return response.text();
}

function pipeToShell(
	script: string,
	{ home, args = [], bin }: { home: string; args?: string[]; bin?: string },
) {
	const path = [bin, dirname(process.execPath), process.env.PATH];
	return spawnSync("/bin/sh", ["-s", "--", ...args], {
		input: script,
		cwd: home,
		env: {
			HOME: home,
			PATH: path.filter((part) => part !== undefined).join(delimiter),
		},
		encoding: "utf8",
		timeout: 30_000,
	});
}

const Plan = z.object({ server: z.string(), workspacesRoot: z.string() });

test("the served script installs the machine program in an empty home and starts it with the options it is given", async () => {
	const home = tempDir();
	const script = await servedScript();

	const first = pipeToShell(script, { home, args: ["--dry-run"] });
	assert.equal(first.status, 0, first.stderr);
	assert.deepEqual(Plan.parse(JSON.parse(first.stdout)), {
		server: "http://127.0.0.1:8787",
		workspacesRoot: join(home, ".pupa", "machine-workspaces"),
	});

	const programs = join(home, ".pupa", "program");
	const installed = readdirSync(programs);
	assert.equal(installed.length, 1);
	const again = pipeToShell(script, { home, args: ["--dry-run"] });
	assert.equal(again.status, 0, again.stderr);
	assert.deepEqual(readdirSync(programs), installed);
});

test("the script connects to the public address even when a proxy forwards a loopback host", async () => {
	const script = await servedScript("https://pupa.example.com/");
	const run = pipeToShell(script, { home: tempDir(), args: ["--dry-run"] });
	assert.equal(run.status, 0, run.stderr);
	assert.equal(
		Plan.parse(JSON.parse(run.stdout)).server,
		"https://pupa.example.com",
	);
});

test("a computer without a recent Node.js is told what to install, and nothing is written", async () => {
	const home = tempDir();
	const bin = tempDir();
	writeFileSync(join(bin, "node"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	const run = pipeToShell(await servedScript(), { home, bin });
	assert.equal(run.status, 1);
	assert.match(run.stderr, /^Pupa needs Node\.js 24 or later\./);
	assert.equal(existsSync(join(home, ".pupa")), false);
});

test("a script cut off mid-download runs nothing", async () => {
	const home = tempDir();
	const script = await servedScript();
	for (const share of [0.01, 0.5, 0.999]) {
		const run = pipeToShell(script.slice(0, script.length * share), { home });
		assert.notEqual(run.status, 0);
	}
	assert.equal(existsSync(join(home, ".pupa")), false);
});
