import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	deliveryListOutcome,
	scriptedProgramDir,
} from "../.claude/skills/verify-pupa/scripts/pupa-verify.ts";
import { lookupCommand } from "../src/runtime/runners/command.ts";
import { blockedLaunchRoots } from "../src/runtime/runners/confine.ts";

const run = promisify(execFile);
const node = process.execPath;
const repo = fileURLToPath(new URL("..", import.meta.url));

const command = async (
	file: string,
	args: string[],
	env?: Record<string, string>,
) => {
	try {
		const result = await run(node, [file, ...args], {
			cwd: repo,
			env: { ...process.env, ...env },
			encoding: "utf8",
		});
		return { code: 0, stdout: result.stdout, stderr: result.stderr };
	} catch (error) {
		const failed = error as { code?: number; stdout?: string; stderr?: string };
		return {
			code: failed.code ?? 1,
			stdout: failed.stdout ?? "",
			stderr: failed.stderr ?? "",
		};
	}
};

test("pupa-ctl help for one command and a dry-run plan", async () => {
	const help = await command("scripts/pupa-ctl.ts", ["help", "cleanup"]);
	assert.equal(help.code, 0);
	assert.match(help.stdout, /--dry-run/);
	assert.match(help.stdout, /change nothing/);

	const refused = await command("scripts/pupa-ctl.ts", [
		"send",
		"hello",
		"--dry-run",
	]);
	assert.equal(refused.code, 1);
	assert.match(refused.stderr, /does not take --dry-run/);
	assert.match(refused.stderr, /pupa-ctl help send/);

	const missing = await command("scripts/pupa-ctl.ts", ["press"]);
	assert.equal(missing.code, 1);
	assert.match(missing.stderr, /pupa-ctl help press/);

	const plan = await command("scripts/pupa-ctl.ts", ["cleanup", "--dry-run"]);
	assert.equal(plan.code, 0, plan.stderr);
	const parsed = JSON.parse(plan.stdout) as {
		dryRun: boolean;
		changed: boolean;
	};
	assert.equal(parsed.dryRun, true);
	assert.equal(parsed.changed, false);

	const changePassword = await command("scripts/pupa-ctl.ts", [
		"change-password",
		"new-password-123",
		"--dry-run",
	]);
	assert.equal(changePassword.code, 0, changePassword.stderr);
	assert.equal(changePassword.stderr.includes("starting session"), false);
	const changePlan = JSON.parse(changePassword.stdout) as {
		changed: boolean;
		arguments: string[];
	};
	assert.equal(changePlan.changed, false);
	assert.deepEqual(changePlan.arguments, ["<redacted>"]);

	const absent = await command("scripts/pupa-ctl.ts", [
		"doctor",
		"--json",
		"--session",
		"absent-145f",
	]);
	assert.equal(absent.code, 0, absent.stderr);
	const doctor = JSON.parse(absent.stdout) as {
		ok: boolean;
		checks: { name: string; ok: boolean; detail: string }[];
	};
	assert.equal(doctor.ok, true);
	assert.equal(doctor.checks[0]?.name, "session");
	assert.match(doctor.checks[0]?.detail ?? "", /Any command starts one/);
});

test("pupa-verify names the missing argument and dry-run deletes nothing", async () => {
	const missing = await command(
		".claude/skills/verify-pupa/scripts/pupa-verify.ts",
		["snapshot"],
	);
	assert.equal(missing.code, 1);
	assert.match(missing.stderr, /Pass the route/);

	const noDryRun = await command(
		".claude/skills/verify-pupa/scripts/pupa-verify.ts",
		["launch", "--dry-run"],
	);
	assert.equal(noDryRun.code, 1);
	assert.match(noDryRun.stderr, /has no --dry-run/);

	const unpicked = await command(
		".claude/skills/verify-pupa/scripts/pupa-verify.ts",
		["stop", "--dry-run", "--run=nope"],
	);
	assert.equal(unpicked.code, 1);
	assert.match(unpicked.stderr, /not a run id/);
	const refusedPlan = JSON.parse(unpicked.stdout) as {
		command: string;
		dryRun: boolean;
		changed: boolean;
		ok: boolean;
		detail: string;
	};
	assert.equal(refusedPlan.command, "stop");
	assert.equal(refusedPlan.dryRun, true);
	assert.equal(refusedPlan.changed, false);
	assert.equal(refusedPlan.ok, false);
	assert.match(refusedPlan.detail, /not a run id/);

	const runId = "20260101010101-abcd";
	const runDir = join(repo, ".verify", runId);
	const dataDir = join(runDir, "data");
	mkdirSync(dataDir, { recursive: true });
	writeFileSync(join(dataDir, "keep.txt"), "stay");
	writeFileSync(
		join(runDir, "instance.json"),
		`${JSON.stringify({
			runId,
			mode: "scripted",
			pid: 1,
			port: 9,
			url: "http://127.0.0.1:9",
			fingerprint: "ignored",
			startedAt: "2026-01-01T00:00:00.000Z",
			stoppedAt: null,
		})}\n`,
	);
	try {
		const plan = await command(
			".claude/skills/verify-pupa/scripts/pupa-verify.ts",
			["stop", "--dry-run", `--run=${runId}`],
		);
		assert.equal(plan.code, 0, plan.stderr);
		const parsed = JSON.parse(plan.stdout) as {
			dryRun: boolean;
			changed: boolean;
		};
		assert.equal(parsed.dryRun, true);
		assert.equal(parsed.changed, false);
		assert.equal(readFileSync(join(dataDir, "keep.txt"), "utf8"), "stay");

		const unhealthy = await command(
			".claude/skills/verify-pupa/scripts/pupa-verify.ts",
			["rooms", "--json", `--run=${runId}`],
		);
		assert.equal(unhealthy.code, 1);
		assert.match(unhealthy.stderr, /failed the doctor/);
		assert.equal(unhealthy.stdout.includes("FAIL"), false);
		const checks = JSON.parse(unhealthy.stdout) as {
			ok: boolean;
			checks: { name: string; ok: boolean }[];
		};
		assert.equal(checks.ok, false);
		assert.equal(
			checks.checks.some((check) => check.name === "process" && !check.ok),
			true,
		);

		const missingRun = await command(
			".claude/skills/verify-pupa/scripts/pupa-verify.ts",
			["doctor", "--json", "--run=nope"],
		);
		assert.equal(missingRun.code, 1);
		assert.match(missingRun.stderr, /not a run id/);
		const selected = JSON.parse(missingRun.stdout) as {
			ok: boolean;
			checks: { name: string; ok: boolean; detail: string }[];
		};
		assert.equal(selected.ok, false);
		assert.equal(selected.checks[0]?.name, "instance");
		assert.match(selected.checks[0]?.detail ?? "", /not a run id/);

		writeFileSync(join(runDir, "instance.json"), "{");
		const truncated = await command(
			".claude/skills/verify-pupa/scripts/pupa-verify.ts",
			["doctor", "--json", `--run=${runId}`],
		);
		assert.equal(truncated.code, 1);
		assert.match(truncated.stderr, /is not JSON/);
		const broken = JSON.parse(truncated.stdout) as {
			ok: boolean;
			checks: { name: string; detail: string }[];
		};
		assert.equal(broken.ok, false);
		assert.equal(broken.checks[0]?.name, "instance");
		assert.match(broken.checks[0]?.detail ?? "", /is not JSON/);

		writeFileSync(join(runDir, "instance.json"), "{}\n");
		const invalid = await command(
			".claude/skills/verify-pupa/scripts/pupa-verify.ts",
			["rooms", "--json", `--run=${runId}`],
		);
		assert.equal(invalid.code, 1);
		const unreadable = JSON.parse(invalid.stdout) as {
			ok: boolean;
			checks: { name: string; detail: string }[];
		};
		assert.equal(unreadable.ok, false);
		assert.match(unreadable.checks[0]?.detail ?? "", /not an instance record/);
	} finally {
		rmSync(runDir, { recursive: true, force: true });
	}
});

test("scripted shims stay outside the project the probe blocks", () => {
	const runId = "20260101010101-shim";
	const bin = scriptedProgramDir(runId, repo);
	const away = scriptedProgramDir(runId, tmpdir());
	const inside = join(repo, ".verify", runId, "fake-bin");
	mkdirSync(bin, { recursive: true });
	mkdirSync(away, { recursive: true });
	mkdirSync(inside, { recursive: true });
	writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	writeFileSync(join(away, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	writeFileSync(join(inside, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	try {
		assert.notEqual(bin, away);
		const accepted = lookupCommand(
			"claude",
			repo,
			{ PATH: bin },
			blockedLaunchRoots(repo),
		);
		assert.equal(accepted.kind, "found");
		const acceptedAway = lookupCommand(
			"claude",
			tmpdir(),
			{ PATH: away },
			blockedLaunchRoots(tmpdir()),
		);
		assert.equal(acceptedAway.kind, "found");
		const rejected = lookupCommand(
			"claude",
			repo,
			{ PATH: inside },
			blockedLaunchRoots(repo),
		);
		assert.equal(rejected.kind, "blocked");
		assert.throws(
			() => scriptedProgramDir(runId, "/"),
			/Pass --dir for a project that contains neither/,
		);
	} finally {
		rmSync(bin, { recursive: true, force: true });
		rmSync(away, { recursive: true, force: true });
		rmSync(join(repo, ".verify", runId), { recursive: true, force: true });
	}
});

test("scripted shims do not follow a prepared symlink", () => {
	const runId = "20260101010101-51a1";
	const target = mkdtempSync(join(tmpdir(), "pupa-shim-target-"));
	const link = join(tmpdir(), "pupa-verify-bin", runId);
	writeFileSync(join(target, "claude"), "original");
	mkdirSync(dirname(link), { recursive: true });
	symlinkSync(target, link);
	try {
		const chosen = scriptedProgramDir(runId, repo);
		assert.notEqual(realpathSync(chosen), realpathSync(target));
		assert.equal(readFileSync(join(target, "claude"), "utf8"), "original");
		const stat = lstatSync(chosen);
		assert.equal(stat.isSymbolicLink(), false);
		assert.equal(stat.isDirectory(), true);
		assert.equal(stat.mode & 0o777, 0o700);
	} finally {
		rmSync(link, { force: true });
		rmSync(target, { recursive: true, force: true });
		const chosen = join(homedir(), ".pupa", "verify-bin", runId);
		rmSync(chosen, { recursive: true, force: true });
	}
});

test("scripted shims are reused by the next machine in the run", () => {
	const runId = "20260101010101-51a2";
	const first = scriptedProgramDir(runId, repo);
	writeFileSync(join(first, "marker"), "kept");
	try {
		const second = scriptedProgramDir(runId, repo);
		const third = scriptedProgramDir(runId, repo);
		assert.equal(second, first);
		assert.equal(third, first);
		assert.equal(readFileSync(join(first, "marker"), "utf8"), "kept");
		const stat = lstatSync(first);
		assert.equal(stat.isSymbolicLink(), false);
		assert.equal(stat.mode & 0o777, 0o700);
	} finally {
		rmSync(first, { recursive: true, force: true });
	}
});

test("stop reports a database drop only when it can connect", async () => {
	const runId = "20260101010101-5701";
	const runDir = join(repo, ".verify", runId);
	const shim = join(tmpdir(), "elsewhere", "pupa-verify-bin", runId);
	const decoy = join(tmpdir(), "not-a-shim");
	const record = {
		runId,
		mode: "scripted",
		pid: 1,
		port: 9,
		url: "http://127.0.0.1:9",
		fingerprint: "ignored",
		databaseUrl: "postgres://pupa:pupa@127.0.0.1:1/pupa_verify_x",
		startedAt: "2026-01-01T00:00:00.000Z",
		stoppedAt: "2026-01-01T00:00:00.000Z",
	};
	mkdirSync(shim, { recursive: true });
	mkdirSync(decoy, { recursive: true });
	mkdirSync(runDir, { recursive: true });
	writeFileSync(join(shim, "claude"), "shim");
	writeFileSync(join(runDir, "scripted-programs"), `${shim}\n${decoy}\n`);
	writeFileSync(join(runDir, "instance.json"), `${JSON.stringify(record)}\n`);
	try {
		const without = await command(
			".claude/skills/verify-pupa/scripts/pupa-verify.ts",
			["stop", "--dry-run", `--run=${runId}`],
			{ DATABASE_URL: "" },
		);
		assert.equal(without.code, 0, without.stderr);
		const denied = JSON.parse(without.stdout) as {
			wouldDropDatabase: boolean;
			wouldDelete: string[];
		};
		assert.equal(denied.wouldDropDatabase, false);
		assert.equal(denied.wouldDelete.includes(shim), true);
		assert.equal(denied.wouldDelete.includes(decoy), false);

		const withUrl = await command(
			".claude/skills/verify-pupa/scripts/pupa-verify.ts",
			["stop", "--dry-run", `--run=${runId}`],
			{ DATABASE_URL: "postgres://pupa:pupa@127.0.0.1:1/pupa" },
		);
		assert.equal(withUrl.code, 0, withUrl.stderr);
		const allowed = JSON.parse(withUrl.stdout) as {
			wouldDropDatabase: boolean;
		};
		assert.equal(allowed.wouldDropDatabase, true);

		writeFileSync(
			join(runDir, "instance.json"),
			`${JSON.stringify({ ...record, databaseUrl: undefined })}\n`,
		);
		const done = await command(
			".claude/skills/verify-pupa/scripts/pupa-verify.ts",
			["stop", `--run=${runId}`],
			{ DATABASE_URL: "" },
		);
		assert.equal(done.code, 0, done.stderr);
		assert.equal(existsSync(shim), false);
		assert.equal(existsSync(decoy), true);
		assert.equal(existsSync(join(runDir, "scripted-programs")), false);
	} finally {
		rmSync(runDir, { recursive: true, force: true });
		rmSync(shim, { recursive: true, force: true });
		rmSync(decoy, { recursive: true, force: true });
	}
});

test("pupa-verify runs when the entry is a symlink", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-verify-"));
	const link = join(dir, "pupa-verify.ts");
	symlinkSync(
		join(repo, ".claude/skills/verify-pupa/scripts/pupa-verify.ts"),
		link,
	);
	try {
		const help = await command(link, ["--help"]);
		assert.equal(help.code, 0, help.stderr);
		assert.match(help.stdout, /pupa-verify <command>/);
		assert.equal(help.stdout.includes("ok  "), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("machine --help and --dry-run do not connect", async () => {
	const help = await command("src/machine/main.ts", ["--help"]);
	assert.equal(help.code, 0);
	assert.match(help.stdout, /--dry-run/);
	assert.match(help.stdout, /PUPA_MACHINE_TOKEN/);

	const exposed = await command("src/machine/main.ts", [
		"--token",
		"pmt_secret",
		"--help",
	]);
	assert.equal(exposed.code, 1);
	assert.match(exposed.stderr, /machine.token_on_command_line/);
	assert.match(exposed.stderr, /Delete this machine/);
	assert.equal(exposed.stdout.includes("pnpm machine --server"), false);

	const missing = await command("src/machine/main.ts", ["--dry-run"]);
	assert.equal(missing.code, 1);
	assert.match(missing.stderr, /machine.invalid_settings/);

	const dir = mkdtempSync(join(tmpdir(), "pupa-machine-"));
	try {
		const plan = await command("src/machine/main.ts", [
			"--dry-run",
			"--server",
			"http://127.0.0.1:9",
			"--dir",
			dir,
		]);
		assert.equal(plan.code, 0, plan.stderr);
		const parsed = JSON.parse(plan.stdout) as Record<string, unknown>;
		assert.equal(parsed.dryRun, true);
		assert.equal(parsed.changed, false);
		assert.equal(parsed.server, "http://127.0.0.1:9");
		assert.equal("token" in parsed, false);

		const hosts = Array.from(
			{ length: 8000 },
			(_, index) => `h${index}.example.com`,
		);
		const large = await command("src/machine/main.ts", [
			"--dry-run",
			"--server",
			"http://127.0.0.1:9",
			"--dir",
			dir,
			...hosts.flatMap((host) => ["--allow-domain", host]),
		]);
		assert.equal(large.code, 0, large.stderr);
		const listed = JSON.parse(large.stdout) as { allowDomains: string[] };
		assert.deepEqual(listed.allowDomains, hosts);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a bad delivery list becomes one JSON check", () => {
	const refused = deliveryListOutcome(500, {
		error: { code: "internal", message: "The database is down." },
	});
	assert.equal(refused.ok, false);
	if (!refused.ok) assert.match(refused.detail, /answered 500/);

	const malformed = deliveryListOutcome(200, { deliveries: "nope" });
	assert.equal(malformed.ok, false);
	if (!malformed.ok) assert.match(malformed.detail, /not the expected JSON/);

	const empty = deliveryListOutcome(200, { deliveries: [] });
	assert.equal(empty.ok, true);
	if (empty.ok) assert.deepEqual(empty.deliveries, []);
});
