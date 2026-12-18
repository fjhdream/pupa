import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { unusedPort } from "./machine-test-helpers.ts";

const entry = fileURLToPath(new URL("./main.ts", import.meta.url));
const dirs: string[] = [];
after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const tempDir = () => {
	const dir = mkdtempSync(join(realpathSync(tmpdir()), "pupa-machine-cli-"));
	dirs.push(dir);
	return dir;
};

const runCli = (
	args: readonly string[],
	options?: { cwd?: string; env?: Record<string, string | undefined> },
) => {
	const inherited = Object.fromEntries(
		Object.entries(process.env).filter(
			([name]) => !name.startsWith("PUPA_") && name !== "INIT_CWD",
		),
	);
	return spawnSync(process.execPath, [entry, ...args], {
		cwd: options?.cwd,
		env: { ...inherited, ...options?.env },
		encoding: "utf8",
		timeout: 30_000,
	});
};

test("machine --dry-run defaults workspacesRoot under HOME without creating it, and parses --mount and PUPA_MACHINE_MOUNTS", () => {
	const home = tempDir();
	const workBase = tempDir();
	const slidesDir = join(workBase, "slides");
	const docsDir = join(workBase, "docs");
	mkdirSync(slidesDir);
	mkdirSync(docsDir);

	const result = runCli(
		[
			"--dry-run",
			"--server",
			"http://127.0.0.1:8787",
			"--mount",
			"slides:演示稿=./slides",
		],
		{
			cwd: workBase,
			env: {
				HOME: home,
				PUPA_MACHINE_MOUNTS: `docs=${docsDir}`,
			},
		},
	);
	assert.equal(result.status, 0, result.stderr);
	const expectedDefault = join(home, ".pupa", "machine-workspaces");
	assert.equal(existsSync(expectedDefault), false);

	const plan = JSON.parse(result.stdout) as {
		dryRun: boolean;
		changed: boolean;
		workspacesRoot: string;
		mounts: { name: string; label: string; rootPath: string }[];
	};
	assert.equal(plan.dryRun, true);
	assert.equal(plan.changed, false);
	assert.equal(plan.workspacesRoot, expectedDefault);
	assert.deepEqual(plan.mounts, [
		{ name: "docs", label: "docs", rootPath: realpathSync.native(docsDir) },
		{
			name: "slides",
			label: "演示稿",
			rootPath: realpathSync.native(slidesDir),
		},
	]);
});

test("machine --dry-run validates explicit --dir and rejects duplicate or invalid mounts", () => {
	const base = tempDir();
	const dirA = join(base, "a");
	const dirB = join(base, "b");
	mkdirSync(dirA);
	mkdirSync(dirB);

	const badDir = runCli([
		"--dry-run",
		"--server",
		"http://127.0.0.1:8787",
		"--dir",
		join(base, "missing"),
	]);
	assert.equal(badDir.status, 1);
	assert.match(badDir.stderr, /machine\.invalid_settings/);

	const dupMount = runCli([
		"--dry-run",
		"--server",
		"http://127.0.0.1:8787",
		"--dir",
		dirA,
		"--mount",
		`work=${dirA}`,
		"--mount",
		`Work=${dirB}`,
	]);
	assert.equal(dupMount.status, 1);
	assert.match(dupMount.stderr, /Duplicate mount name/);
});

test("machine --help documents --dir and --mount flags", () => {
	const help = runCli(["--help"]);
	assert.equal(help.status, 0, help.stderr);
	assert.match(help.stdout, /--mount <name>=<directory>/);
	assert.match(help.stdout, /PUPA_MACHINE_MOUNTS/);
	assert.match(help.stdout, /machine-workspaces/);
});

test("machine validates the server before reading credentials and prints only its origin", () => {
	const result = runCli([
		"--dry-run",
		"--server",
		"https://pupa.example.org/?token=secret",
	]);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(JSON.parse(result.stdout).server, "https://pupa.example.org");
	assert.doesNotMatch(result.stdout + result.stderr, /secret/);
	for (const url of ["ftp://host", "https://name:secret@host"]) {
		const invalid = runCli(["--server", url]);
		assert.equal(invalid.status, 1);
		assert.match(invalid.stderr, /machine\.invalid_settings/);
		assert.doesNotMatch(invalid.stdout + invalid.stderr, /secret/);
	}
});

test("machine --dry-run takes --exit-when-idle only as whole seconds", () => {
	function dry(seconds: string) {
		return runCli([
			"--dry-run",
			"--server",
			"http://127.0.0.1:8787",
			"--dir",
			tempDir(),
			"--exit-when-idle",
			seconds,
		]);
	}
	const accepted = dry("120");
	assert.equal(accepted.status, 0, accepted.stderr);
	assert.equal(JSON.parse(accepted.stdout).exitWhenIdleSeconds, 120);
	for (const seconds of ["0", "1.5", "soon"]) {
		const refused = dry(seconds);
		assert.equal(refused.status, 1, seconds);
		assert.match(refused.stderr, /machine\.invalid_settings/);
	}
});

test("machine --exit-when-idle exits 0 when nothing arrives, even with the server unreachable", async () => {
	const port = await unusedPort();
	const result = runCli(
		["--server", `http://127.0.0.1:${port}`, "--exit-when-idle", "1"],
		{
			cwd: tempDir(),
			env: { HOME: tempDir(), PUPA_MACHINE_TOKEN: `pmt_${"a".repeat(43)}` },
		},
	);
	assert.equal(result.status, 0, result.stderr);
	assert.match(`${result.stdout}${result.stderr}`, /machine\.idle_exit/);
});
