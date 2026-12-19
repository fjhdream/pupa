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
import { machineBundle } from "./bundle.ts";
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
					argv.some((arg) => arg.startsWith(home) && arg.endsWith("main.ts"))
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

const anyBundle = { sha256: "0".repeat(64), filesJson: '{"files":{}}' };

class Unreachable extends Error {}

function wakingSandbox(start: SandboxShell["start"]) {
	const pauses: number[] = [];
	const driver = createShellDriver({
		create: async () => {
			throw new Error("not used");
		},
		open: async (ref) => ({
			ref,
			shell: {
				run: async () => ({ exitCode: 0 }),
				write: async () => {},
				start,
			},
			destroy: async () => {},
		}),
		codeOf: (error) => (error instanceof Unreachable ? "network" : undefined),
		wakingRetryDelaysMs: [10, 20, 30],
		pause: async (ms) => {
			pauses.push(ms);
		},
	});
	async function ensureRunning() {
		const sandbox = await driver.open(SandboxRef.parse("asleep"));
		assert.notEqual(sandbox, "gone");
		if (sandbox === "gone") throw new Error("unreachable");
		return sandbox.ensureRunning({
			bundle: anyBundle,
			idleExitSeconds: 60,
			env: unreachable,
		});
	}
	return { pauses, ensureRunning };
}

test("a launch that cannot reach a waking sandbox tries again until it starts the program", async () => {
	let calls = 0;
	const { pauses, ensureRunning } = wakingSandbox(async () => {
		calls += 1;
		if (calls < 3) throw new Unreachable();
		return "started";
	});

	assert.equal(await ensureRunning(), "started");
	assert.equal(calls, 3);
	assert.deepEqual(pauses, [10, 20]);
});

test("a retried launch that finds the program running leaves it alone", async () => {
	let calls = 0;
	const { ensureRunning } = wakingSandbox(async () => {
		calls += 1;
		if (calls === 1) throw new Unreachable();
		return { exitCode: 75 };
	});

	assert.equal(await ensureRunning(), "already-running");
	assert.equal(calls, 2);
});

test("a launch that never reaches the sandbox fails as unreachable after its last try", async () => {
	let calls = 0;
	const { pauses, ensureRunning } = wakingSandbox(async () => {
		calls += 1;
		throw new Unreachable();
	});

	await assert.rejects(ensureRunning(), (error) => {
		assert.ok(error instanceof SandboxError);
		assert.deepEqual([error.code, error.step], ["network", "launch"]);
		return true;
	});
	assert.equal(calls, 4);
	assert.deepEqual(pauses, [10, 20, 30]);
});

test("a launch that fails for another reason is not tried again", async () => {
	let calls = 0;
	const { pauses, ensureRunning } = wakingSandbox(async () => {
		calls += 1;
		throw new Error("the platform refused the command");
	});

	await assert.rejects(ensureRunning(), (error) => {
		assert.ok(error instanceof SandboxError);
		assert.deepEqual([error.code, error.step], ["launch-failed", "launch"]);
		return true;
	});
	assert.equal(calls, 1);
	assert.deepEqual(pauses, []);
});
