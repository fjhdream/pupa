import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";
import { z } from "zod";
import { connectScriptPath } from "../../packages/contract/src/connect.ts";
import { connectRoutes } from "./connect-script.ts";
import { type NodeRelease, nodeRelease } from "./node-release.ts";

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

async function servedScript(publicUrl?: string, release?: NodeRelease) {
	const app = new Hono();
	connectRoutes(
		app,
		publicUrl === undefined ? undefined : new URL(publicUrl),
		release,
	);
	const response = await app.request(connectScriptPath, {
		headers: { host: "127.0.0.1:8787" },
	});
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("cache-control"), "no-store");
	return response.text();
}

function pipeToShell(
	script: string,
	{
		home,
		args = [],
		bin,
		env = {},
	}: {
		home: string;
		args?: string[];
		bin?: string;
		env?: Record<string, string>;
	},
) {
	const path = [bin, dirname(process.execPath), process.env.PATH];
	return spawnSync("/bin/sh", ["-s", "--", ...args], {
		input: script,
		cwd: home,
		env: {
			...env,
			HOME: home,
			PATH: path.filter((part) => part !== undefined).join(delimiter),
		},
		encoding: "utf8",
		timeout: 30_000,
	});
}

// Puts commands ahead of the real ones. Without others, no Node.js is found.
function binWith(commands: Record<string, string> = {}) {
	const bin = tempDir();
	for (const [name, body] of Object.entries({ node: "exit 1", ...commands })) {
		writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	}
	return bin;
}

// A mirror whose Node.js is a script that starts the one running this test.
function nodeMirror(version: string) {
	const mirror = tempDir();
	const name = `node-${version}-${process.platform}-${process.arch}`;
	const work = tempDir();
	mkdirSync(join(work, name, "bin"), { recursive: true });
	writeFileSync(
		join(work, name, "bin", "node"),
		`#!/bin/sh\nexec "${process.execPath}" "$@"\n`,
		{ mode: 0o755 },
	);
	mkdirSync(join(mirror, version));
	// tar reads the compression from the file, so gzip serves both names.
	const lines = ["tar.gz", "tar.xz"].map((format) => {
		const archive = join(mirror, version, `${name}.${format}`);
		execFileSync("tar", ["-czf", archive, "-C", work, name]);
		const sha256 = createHash("sha256").update(readFileSync(archive));
		return `${sha256.digest("hex")}  ${name}.${format}`;
	});
	return {
		release: { version, checksums: lines.join("\n") },
		env: { PUPA_NODE_MIRROR: pathToFileURL(mirror).href },
	};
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

test("a computer without a recent Node.js downloads one for Pupa alone and uses it again next time", async () => {
	const home = tempDir();
	const bin = binWith();
	const { release, env } = nodeMirror("v99.0.0");
	const script = await servedScript(undefined, release);

	const first = pipeToShell(script, { home, bin, env, args: ["--dry-run"] });
	assert.equal(first.status, 0, first.stderr);
	assert.equal(
		Plan.parse(JSON.parse(first.stdout)).server,
		"http://127.0.0.1:8787",
	);
	assert.match(first.stderr, /^This computer has no Node\.js 24 or later\./);
	assert.deepEqual(readdirSync(join(home, ".pupa", "node")), ["v99.0.0"]);
	assert.deepEqual(readdirSync(join(home, ".pupa", "node", "v99.0.0")), [
		"node",
	]);

	const offline = { PUPA_NODE_MIRROR: "file:///nowhere" };
	const again = pipeToShell(script, {
		home,
		bin,
		env: offline,
		args: ["--dry-run"],
	});
	assert.equal(again.status, 0, again.stderr);
	assert.equal(again.stderr, "");
});

test("a Node.js that cannot be downloaded or is not the expected one is not run or kept", async () => {
	const { release, env } = nodeMirror("v99.0.0");
	const tampered = {
		...release,
		checksums: release.checksums.replace(/^[0-9a-f]{64}/gm, "0".repeat(64)),
	};
	const cases = [
		{
			release,
			env: { PUPA_NODE_MIRROR: "file:///nowhere" },
			says: /The download failed\./,
		},
		{
			release: tampered,
			env,
			says: /The downloaded Node\.js is not the one Pupa expects/,
		},
	];
	for (const { release, env, says } of cases) {
		const home = tempDir();
		const script = await servedScript(undefined, release);
		const run = pipeToShell(script, { home, bin: binWith(), env });
		assert.equal(run.status, 1);
		assert.match(run.stderr, says);
		assert.deepEqual(readdirSync(join(home, ".pupa")), ["node"]);
		assert.deepEqual(readdirSync(join(home, ".pupa", "node")), []);
	}
});

test("a computer Node.js has no build for is told what to install, and nothing is written", async () => {
	const home = tempDir();
	const bin = binWith({ uname: "echo riscv64" });
	const run = pipeToShell(await servedScript(), { home, bin });
	assert.equal(run.status, 1);
	assert.match(run.stderr, /Install Node\.js 24 or later/);
	assert.equal(existsSync(join(home, ".pupa")), false);
});

test("the pinned Node.js has a checksum for every computer the script supports", () => {
	const lines = nodeRelease.checksums.split("\n");
	for (const build of [
		"darwin-arm64",
		"darwin-x64",
		"linux-arm64",
		"linux-x64",
	]) {
		for (const format of ["tar.gz", "tar.xz"]) {
			const name = `node-${nodeRelease.version}-${build}.${format}`;
			const found = lines.filter((line) => line.endsWith(`  ${name}`));
			assert.equal(found.length, 1, name);
			assert.match(found[0] ?? "", /^[0-9a-f]{64} {2}/);
		}
	}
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
