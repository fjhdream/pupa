import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { MachineToken } from "../../../../packages/contract/src/machine-api.ts";
import { newToken } from "../accounts/index.ts";
import { machineBundle, machineProgram } from "./bundle.ts";
import { type LaunchEnv, SandboxError } from "./driver.ts";
import { SandboxRef } from "./rows.ts";
import { createShellDriver, type SandboxShell } from "./shell-driver.ts";

const linuxOnly =
	process.platform === "linux"
		? false
		: "the sandbox scripts need Linux: flock, GNU mv -T and /proc";

const unreachable: LaunchEnv = {
	ANTHROPIC_AUTH_TOKEN: "test-model-key",
	PUPA_SERVER: "http://127.0.0.1:9",
};

function shellIn(home: string): SandboxShell {
	function envOf(env: Readonly<Record<string, string>> = {}) {
		return {
			PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
			HOME: home,
			...env,
		};
	}
	return {
		run: (script, { env, timeoutSec }) =>
			new Promise((resolve) => {
				const child = spawn("sh", ["-c", script], {
					env: envOf(env),
					stdio: "ignore",
					timeout: timeoutSec * 1_000,
				});
				child.on("exit", (code) => resolve({ exitCode: code ?? -1 }));
			}),
		write: async (path, data, mode) => {
			writeFileSync(path, data, { mode });
		},
		start: (script, { env, earlyExitMs }) =>
			new Promise((resolve) => {
				const child = spawn("sh", ["-c", script], {
					env: envOf(env),
					stdio: "ignore",
					detached: true,
				});
				const timer = setTimeout(() => {
					child.unref();
					resolve("started");
				}, earlyExitMs);
				child.on("exit", (code) => {
					clearTimeout(timer);
					resolve({ exitCode: code ?? -1 });
				});
			}),
	};
}

function sandboxIn(t: TestContext, shell = shellIn) {
	const home = mkdtempSync(join(tmpdir(), "pupa-sandbox-home-"));
	const ref = SandboxRef.parse("local-sandbox");
	const driver = createShellDriver({
		create: async () => ({ ref, shell: shell(home), destroy: async () => {} }),
		open: async () => "gone",
		earlyExitMs: 1_500,
	});
	t.after(() => {
		for (const pid of programsUnder(home)) {
			kill(pid);
		}
		rmSync(home, { recursive: true, force: true });
	});
	return { home, driver };
}

function kill(pid: number) {
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// It has exited already.
	}
}

function programsUnder(home: string): number[] {
	return readdirSync("/proc")
		.filter((name) => /^\d+$/.test(name))
		.flatMap((name) => {
			try {
				const argv = readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0");
				return argv[0]?.endsWith("node") &&
					argv.some(
						(arg) => arg.startsWith(home) && arg.endsWith(machineProgram),
					)
					? [Number(name)]
					: [];
			} catch {
				return [];
			}
		});
}

async function oneProgramUnder(home: string) {
	for (let tries = 0; tries < 100; tries += 1) {
		const [pid, ...more] = programsUnder(home);
		if (pid !== undefined && more.length === 0) return pid;
		await sleep(100);
	}
	throw new Error("no single machine program came up");
}

async function goneProcess(pid: number) {
	for (let tries = 0; tries < 200; tries += 1) {
		if (!existsSync(`/proc/${pid}`)) return;
		await sleep(100);
	}
	throw new Error(`process ${pid} is still running`);
}

async function ensureRunning(
	driver: ReturnType<typeof sandboxIn>["driver"],
	token: MachineToken | undefined,
	idleExitSeconds = 60,
) {
	const sandbox = await driver.create();
	if (token !== undefined) await sandbox.writeToken(token);
	return sandbox.ensureRunning({
		bundle: await machineBundle(),
		idleExitSeconds,
		env: unreachable,
	});
}

test("a first launch installs the bundle and starts one program that holds no token and no lock", {
	skip: linuxOnly,
}, async (t) => {
	const { home, driver } = sandboxIn(t);
	const token = newToken.machine();
	const { sha256 } = await machineBundle();

	assert.equal(await ensureRunning(driver, token), "started");

	const tokenFile = join(home, ".pupa/sandbox/token");
	assert.equal(readFileSync(tokenFile, "utf8"), token);
	assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
	assert.ok(existsSync(join(home, ".pupa/sandbox/bundles", sha256, ".ready")));
	const pid = await oneProgramUnder(home);
	const seen = [
		readFileSync(`/proc/${pid}/cmdline`, "utf8"),
		readFileSync(`/proc/${pid}/environ`, "utf8"),
	];
	assert.ok(seen.every((text) => !text.includes(token)));
	const lock = join(home, ".pupa/sandbox/lock");
	const open = readdirSync(`/proc/${pid}/fd`).map((fd) => {
		try {
			return readlinkSync(`/proc/${pid}/fd/${fd}`);
		} catch {
			return "";
		}
	});
	assert.ok(!open.includes(lock), "the program does not hold the lock");
});

test("a launch while a program runs leaves it alone, and one after it dies starts another", {
	skip: linuxOnly,
}, async (t) => {
	const { home, driver } = sandboxIn(t);
	const token = newToken.machine();
	assert.equal(await ensureRunning(driver, token), "started");
	const first = await oneProgramUnder(home);

	assert.equal(await ensureRunning(driver, token), "already-running");
	assert.deepEqual(programsUnder(home), [first]);

	kill(first);
	await goneProcess(first);
	assert.equal(await ensureRunning(driver, token), "started");
	assert.notEqual(await oneProgramUnder(home), first);
});

test("a launch removes other bundles and keeps its own", {
	skip: linuxOnly,
}, async (t) => {
	const { home, driver } = sandboxIn(t);
	const old = join(home, ".pupa/sandbox/bundles", "0".repeat(64));
	mkdirSync(old, { recursive: true });
	writeFileSync(join(old, ".ready"), "");

	assert.equal(await ensureRunning(driver, newToken.machine()), "started");
	await oneProgramUnder(home);

	const { sha256 } = await machineBundle();
	assert.deepEqual(readdirSync(join(home, ".pupa/sandbox/bundles")), [sha256]);
});

test("a program with nothing to do exits by itself, and the next launch starts it again", {
	skip: linuxOnly,
}, async (t) => {
	const { home, driver } = sandboxIn(t);
	const token = newToken.machine();
	assert.equal(await ensureRunning(driver, token, 3), "started");

	await goneProcess(await oneProgramUnder(home));
	assert.equal(await ensureRunning(driver, token, 3), "started");
});

test("a sandbox with no token refuses the launch", {
	skip: linuxOnly,
}, async (t) => {
	const { home, driver } = sandboxIn(t);
	await assert.rejects(
		ensureRunning(driver, undefined),
		(error) => error instanceof SandboxError && error.code === "token-failed",
	);
	assert.deepEqual(programsUnder(home), []);
});

test("a bundle cut short in upload installs nothing", {
	skip: linuxOnly,
}, async (t) => {
	const { home, driver } = sandboxIn(t, (home) => {
		const shell = shellIn(home);
		return {
			...shell,
			write: (path, data, mode) =>
				shell.write(path, data.slice(0, 1_000), mode),
		};
	});
	await assert.rejects(
		ensureRunning(driver, newToken.machine()),
		(error) => error instanceof SandboxError && error.code === "bundle-failed",
	);
	assert.deepEqual(readdirSync(join(home, ".pupa/sandbox/bundles")), []);
	assert.deepEqual(programsUnder(home), []);
});
