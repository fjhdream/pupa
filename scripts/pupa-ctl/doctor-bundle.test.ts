import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
	type DiagnosticBundle,
	findLeakedSecrets,
	redactDiagnosticBundle,
} from "../../packages/contract/src/diagnostics/index.ts";
import { TraceId } from "../../packages/contract/src/ids.ts";
import {
	createDoctorBundleSink,
	type DoctorCheck,
	emitDoctorBundle,
} from "./doctor-bundle.ts";
import { repoRoot } from "./session.ts";

const run = promisify(execFile);

const runCtl = async (args: string[]) => {
	try {
		const result = await run(
			process.execPath,
			["scripts/pupa-ctl.ts", ...args],
			{
				cwd: repoRoot,
				encoding: "utf8",
			},
		);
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

const makeSampleRawBundle = (): DiagnosticBundle => ({
	schemaVersion: "1.0",
	generatedAt: "2026-12-13T00:00:00.000Z",
	redactionVersion: "pupa.redacted.v1",
	surface: "cli",
	runtime: {
		appVersion: "0.1.6",
		contractWeb: "2.1.0",
		contractMachine: "2.0.0",
		os: "darwin-arm64",
		engine: "pupa-ctl / node v24.0.0",
		mode: "local",
	},
	causal: {
		traceId: TraceId.parse("trc_doctor0000000001"),
	},
	fault: {
		kind: "domain",
		domain: "pupa-ctl",
		visibility: "manual-capture",
		faultClass: "system",
		code: "doctor_healthy",
		surfaceMessage: "pupa-ctl doctor passed",
		primarySlice: "doctor_checks",
	},
	slices: {
		doctor_checks: {
			session: "unit",
			allOk: true,
			checkCount: 1,
			failedChecks: [],
			checks: [{ name: "session", ok: true, detail: "healthy" }],
		},
	},
	ringStats: {
		alertCapacity: 64,
		routineCapacity: 192,
		totalRecorded: 1,
		droppedByOverflow: 0,
		collapsedByRateLimit: 0,
	},
	events: [],
});

test("createDoctorBundleSink enforces Redacted<DiagnosticBundle> at compile time and supports stdout JSON/text + atomic 0o600 file output", async () => {
	const raw = makeSampleRawBundle();
	const redacted = redactDiagnosticBundle(raw);

	const compileCheck = (sink: ReturnType<typeof createDoctorBundleSink>) => {
		// @ts-expect-error DiagnosticSink must reject unredacted DiagnosticBundle
		void sink.emit(raw);
	};
	assert.equal(typeof compileCheck, "function");

	const jsonChunks: string[] = [];
	const jsonSink = createDoctorBundleSink({
		write: (chunk) => jsonChunks.push(chunk),
	});
	const jsonRes = await jsonSink.emit(redacted);
	assert.equal(jsonRes.ok, true);
	if (jsonRes.ok) {
		assert.equal(jsonRes.method, "stdout");
		const out = jsonChunks.join("");
		assert.equal(Buffer.byteLength(out, "utf8"), jsonRes.bytes);
		const parsed = JSON.parse(out) as DiagnosticBundle;
		assert.equal(parsed.redactionVersion, "pupa.redacted.v1");
		assert.equal(parsed.surface, "cli");
		assert.equal(parsed.causal.traceId, "trc_doctor0000000001");
	}

	const textChunks: string[] = [];
	const textSink = createDoctorBundleSink({
		format: "text",
		write: (chunk) => textChunks.push(chunk),
	});
	const textRes = await textSink.emit(redacted);
	assert.equal(textRes.ok, true);
	if (textRes.ok) {
		assert.equal(textRes.method, "stdout");
		const text = textChunks.join("");
		assert.ok(text.includes("=== PUPA DIAGNOSTIC REPORT v1 ==="));
		assert.ok(text.includes("[slice:doctor_checks PRIMARY]"));
		assert.ok(Buffer.byteLength(text, "utf8") <= 16_384);
	}

	const dir = mkdtempSync(join(tmpdir(), "pupa-doctor-sink-"));
	try {
		const outPath = join(dir, "nested", "doctor-bundle.json");
		const fileSink = createDoctorBundleSink({ outPath });
		const fileRes = await fileSink.emit(redacted);
		assert.equal(fileRes.ok, true);
		if (fileRes.ok && fileRes.method === "file") {
			assert.equal(fileRes.location, outPath);
			const content = readFileSync(outPath, "utf8");
			assert.equal(Buffer.byteLength(content, "utf8"), fileRes.bytes);
			assert.equal(existsSync(`${outPath}.tmp`), false);
			const stat = lstatSync(outPath);
			assert.equal(stat.isSymbolicLink(), false);
			assert.equal(stat.mode & 0o777, 0o600);
			const parsed = JSON.parse(content) as DiagnosticBundle;
			assert.equal(parsed.redactionVersion, "pupa.redacted.v1");
		} else {
			assert.fail("expected file sink emit result");
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("createDoctorBundleSink refuses symlink targets and pre-existing .tmp symlinks", async () => {
	const redacted = redactDiagnosticBundle(makeSampleRawBundle());
	const dir = mkdtempSync(join(tmpdir(), "pupa-doctor-symlink-"));
	try {
		const victim = join(dir, "victim.json");
		writeFileSync(victim, "keep-me-intact", "utf8");

		const linkPath = join(dir, "bundle-link.json");
		symlinkSync(victim, linkPath);

		const sink = createDoctorBundleSink({ outPath: linkPath });
		const res = await sink.emit(redacted);
		assert.equal(res.ok, false);
		if (!res.ok) {
			assert.equal(res.reason, "out_path_is_symlink");
		}
		assert.equal(readFileSync(victim, "utf8"), "keep-me-intact");

		const danglingLink = join(dir, "dangling.json");
		symlinkSync(join(dir, "nonexistent-target.json"), danglingLink);
		const danglingRes = await createDoctorBundleSink({
			outPath: danglingLink,
		}).emit(redacted);
		assert.equal(danglingRes.ok, false);
		if (!danglingRes.ok) {
			assert.equal(danglingRes.reason, "out_path_is_symlink");
		}

		const guardedOut = join(dir, "guarded.json");
		symlinkSync(victim, `${guardedOut}.tmp`);
		const tmpLinkRes = await createDoctorBundleSink({
			outPath: guardedOut,
		}).emit(redacted);
		assert.equal(tmpLinkRes.ok, false);
		if (!tmpLinkRes.ok) {
			assert.equal(tmpLinkRes.reason, "tmp_path_is_symlink");
		}
		assert.equal(readFileSync(victim, "utf8"), "keep-me-intact");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("emitDoctorBundle enforces D2 Option C log tail gating and zero secret leakage", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-doctor-d2-"));
	const pmtSecret = "pmt_MachineSecretCanary9876543210abcdef";
	const pssSecret = "pss_SessionSecretCanary1234567890fedcba";
	const bearerSecret = "Bearer secret_bearer_token_canary_9999";
	const userPath = "/Users/alice/private-repo/config.env";
	const logPath = join(dir, "app.log");
	writeFileSync(
		logPath,
		[
			`[server] booting from ${userPath}`,
			`[server] Authorization: ${bearerSecret}`,
			`[server] Cookie: pupa_session=${pssSecret}`,
			`[server] machine token ${pmtSecret} failed handshake`,
			"[server] FATAL database lock timeout on session_test",
		].join("\n"),
		"utf8",
	);

	try {
		const okChunks: string[] = [];
		const okChecks: DoctorCheck[] = [
			{ name: "daemon", ok: true, detail: "pid 4242 answers" },
			{ name: "server", ok: true, detail: "pid 4243 answers at 127.0.0.1" },
		];
		const okEmit = await emitDoctorBundle({
			session: "healthy-test",
			checks: okChecks,
			hasSessionRecord: true,
			leftoverProcesses: 0,
			serverLogPath: logPath,
			write: (chunk) => okChunks.push(chunk),
		});
		assert.equal(okEmit.allOk, true);
		assert.equal(okEmit.result.ok, true);
		const okText = okChunks.join("");
		assert.deepEqual(findLeakedSecrets(okText), []);
		const okBundle = JSON.parse(okText) as DiagnosticBundle;
		assert.equal(okBundle.slices.doctor_checks?.allOk, true);
		assert.deepEqual(okBundle.slices.doctor_checks?.failedChecks, []);
		assert.equal("serverLogTail" in (okBundle.slices.cli_runtime ?? {}), false);

		const failChunks: string[] = [];
		const failChecks: DoctorCheck[] = [
			{
				name: "server",
				ok: false,
				detail: `request failed at ${userPath} with Authorization: ${bearerSecret}, ${pmtSecret}, Cookie: pupa_session=${pssSecret}`,
			},
		];
		const failEmit = await emitDoctorBundle({
			session: "broken-test",
			checks: failChecks,
			hasSessionRecord: true,
			leftoverProcesses: 1,
			serverLogPath: logPath,
			write: (chunk) => failChunks.push(chunk),
		});
		assert.equal(failEmit.allOk, false);
		assert.equal(failEmit.result.ok, true);
		const failText = failChunks.join("");
		assert.deepEqual(findLeakedSecrets(failText), []);
		assert.equal(failText.includes(pmtSecret), false);
		assert.equal(failText.includes(pssSecret), false);
		assert.equal(failText.includes("secret_bearer_token_canary_9999"), false);
		assert.equal(failText.includes("/Users/alice"), false);

		const failBundle = JSON.parse(failText) as DiagnosticBundle;
		assert.equal(failBundle.slices.doctor_checks?.allOk, false);
		assert.deepEqual(failBundle.slices.doctor_checks?.failedChecks, ["server"]);
		const logTail = failBundle.slices.cli_runtime?.serverLogTail;
		assert.ok(Array.isArray(logTail) && logTail.length === 5);
		assert.ok(
			logTail.some(
				(line) =>
					typeof line === "string" && line.includes("FATAL database lock"),
			),
		);
		assert.ok(
			logTail.some(
				(line) =>
					typeof line === "string" && line.includes("/Users/<redacted>/"),
			),
		);

		const hugeLogPath = join(dir, "huge-no-newline.log");
		writeFileSync(
			hugeLogPath,
			JSON.stringify({ cookie: `${"a".repeat(40_000)}SENSITIVE_END` }),
			"utf8",
		);
		const hugeChunks: string[] = [];
		await emitDoctorBundle({
			session: "huge-log-test",
			checks: failChecks,
			hasSessionRecord: true,
			serverLogPath: hugeLogPath,
			write: (chunk) => hugeChunks.push(chunk),
		});
		const hugeText = hugeChunks.join("");
		assert.equal(hugeText.includes("SENSITIVE_END"), false);
		assert.equal(hugeText.includes("a".repeat(10)), false);
		const hugeBundle = JSON.parse(hugeText) as DiagnosticBundle;
		assert.equal(
			"serverLogTail" in (hugeBundle.slices.cli_runtime ?? {}),
			false,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("pupa-ctl doctor --bundle CLI supports stdout, --out file, symlink refusal, and rejects --out without --bundle", async () => {
	const stdoutRun = await runCtl([
		"doctor",
		"--bundle",
		"--session",
		"absent-test",
	]);
	assert.equal(stdoutRun.code, 0, stdoutRun.stderr);
	assert.deepEqual(findLeakedSecrets(stdoutRun.stdout), []);
	const stdoutBundle = JSON.parse(stdoutRun.stdout) as DiagnosticBundle;
	assert.equal(stdoutBundle.schemaVersion, "1.0");
	assert.equal(stdoutBundle.redactionVersion, "pupa.redacted.v1");
	assert.equal(stdoutBundle.surface, "cli");
	assert.equal(stdoutBundle.slices.doctor_checks?.session, "absent-test");
	assert.equal(stdoutBundle.slices.doctor_checks?.allOk, true);
	assert.equal(stdoutBundle.slices.cli_runtime?.hasSessionRecord, false);
	assert.equal(stdoutBundle.slices.cli_runtime?.leftoverProcesses, 0);

	const dir = mkdtempSync(join(tmpdir(), "pupa-ctl-doctor-cli-"));
	try {
		const outPath = join(dir, "bundle.json");
		const fileRun = await runCtl([
			"doctor",
			"--bundle",
			"--out",
			outPath,
			"--session",
			"absent-test",
		]);
		assert.equal(fileRun.code, 0, fileRun.stderr);
		assert.match(fileRun.stdout, /wrote diagnostic bundle/);
		assert.equal(existsSync(outPath), true);
		const fileStat = lstatSync(outPath);
		assert.equal(fileStat.mode & 0o777, 0o600);
		const fileRaw = readFileSync(outPath, "utf8");
		assert.deepEqual(findLeakedSecrets(fileRaw), []);
		const fileBundle = JSON.parse(fileRaw) as DiagnosticBundle;
		assert.equal(fileBundle.slices.doctor_checks?.session, "absent-test");

		const jsonFileRun = await runCtl([
			"doctor",
			"--bundle",
			"--json",
			"--out",
			outPath,
			"--session",
			"absent-test",
		]);
		assert.equal(jsonFileRun.code, 0, jsonFileRun.stderr);
		const summary = JSON.parse(jsonFileRun.stdout) as {
			ok: boolean;
			method: string;
			location: string;
			bytes: number;
		};
		assert.equal(summary.ok, true);
		assert.equal(summary.method, "file");
		assert.equal(summary.location, outPath);
		assert.ok(summary.bytes > 0);

		const victim = join(dir, "victim.txt");
		writeFileSync(victim, "untouched", "utf8");
		const symlinkOut = join(dir, "evil-link.json");
		symlinkSync(victim, symlinkOut);
		const symlinkRun = await runCtl([
			"doctor",
			"--bundle",
			"--out",
			symlinkOut,
			"--session",
			"absent-test",
		]);
		assert.equal(symlinkRun.code, 1);
		assert.match(symlinkRun.stderr, /symbolic link/i);
		assert.equal(readFileSync(victim, "utf8"), "untouched");

		const missingBundleFlag = await runCtl([
			"doctor",
			"--out",
			join(dir, "should-not-exist.json"),
			"--session",
			"absent-test",
		]);
		assert.equal(missingBundleFlag.code, 1);
		assert.match(missingBundleFlag.stderr, /--out requires --bundle on doctor/);
		assert.equal(existsSync(join(dir, "should-not-exist.json")), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("emitDoctorBundle scrubs multiline pretty-printed HAR JSON and omits truncated mid-entry log fragments", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-doctor-multiline-"));
	try {
		const failChecks: DoctorCheck[] = [
			{ name: "server", ok: false, detail: "server crashed" },
		];

		const prettyLog = join(dir, "app.log");
		const harLines = JSON.stringify(
			{ name: "cookie", value: "sessionid=SUPERSECRET_RAW" },
			null,
			2,
		).split("\n");
		const prefixedHarLines = JSON.stringify(
			{ value: "sessionid=SUPERSECRET_PREFIXED", name: "cookie" },
			null,
			2,
		)
			.split("\n")
			.map((l) => `07:50:12.123 server ${l}`);
		writeFileSync(
			prettyLog,
			[
				...harLines,
				prefixedHarLines[0],
				prefixedHarLines[1],
				"07:50:12.124 vite   hmr update",
				prefixedHarLines[2],
				prefixedHarLines[3],
			].join("\n"),
			"utf8",
		);
		const prettyChunks: string[] = [];
		await emitDoctorBundle({
			session: "multiline-test",
			checks: failChecks,
			hasSessionRecord: true,
			serverLogPath: prettyLog,
			write: (chunk) => prettyChunks.push(chunk),
		});
		const prettyOut = prettyChunks.join("");
		assert.equal(prettyOut.includes("SUPERSECRET_RAW"), false);
		assert.equal(prettyOut.includes("SUPERSECRET_PREFIXED"), false);
		assert.equal(prettyOut.includes("[REDACTED]"), true);
		assert.equal(prettyOut.includes("hmr update"), true);

		const truncatedLog = join(dir, "truncated-mid-har.log");
		const padLine = `07:49:00.000 server ${"p".repeat(120)}\n`;
		const prefixPad = padLine.repeat(260);
		const cutPrefix =
			'07:50:00.000 server {\n07:50:00.000 server   "name": "cookie",\n';
		const padBeforeValue = `07:50:00.000 server   "pad": "${"q".repeat(32_600)}",\n`;
		const afterCut =
			'07:50:00.000 server   "value": "sessionid=SUPERSECRET_ORPHAN"\n07:50:00.000 server }\n07:50:00.001 server info recovered_after_cut\n';
		writeFileSync(
			truncatedLog,
			`${prefixPad}${cutPrefix}${padBeforeValue}${afterCut}`,
			"utf8",
		);
		const truncChunks: string[] = [];
		await emitDoctorBundle({
			session: "truncated-mid-har",
			checks: failChecks,
			hasSessionRecord: true,
			serverLogPath: truncatedLog,
			write: (chunk) => truncChunks.push(chunk),
		});
		const truncOut = truncChunks.join("");
		assert.equal(truncOut.includes("SUPERSECRET_ORPHAN"), false);
		assert.equal(truncOut.includes("recovered_after_cut"), true);

		const tailChunks: string[] = [];
		await emitDoctorBundle({
			session: "pre-sliced-tail",
			checks: failChecks,
			hasSessionRecord: true,
			serverLogTail: [
				'  "value": "sessionid=SUPERSECRET_PRESLICED"',
				"}",
				'{"level":"error","event":"after_presliced"}',
			],
			write: (chunk) => tailChunks.push(chunk),
		});
		const tailOut = tailChunks.join("");
		assert.equal(tailOut.includes("SUPERSECRET_PRESLICED"), false);
		assert.equal(tailOut.includes("after_presliced"), true);

		const unclosedTupleLog = join(dir, "unclosed-tuple.log");
		writeFileSync(
			unclosedTupleLog,
			'07:50:12.123 server ["cookie","sessionid=SUPERSECRET_UNCLOSED"\n',
			"utf8",
		);
		const tupleChunks: string[] = [];
		await emitDoctorBundle({
			session: "unclosed-tuple",
			checks: failChecks,
			hasSessionRecord: true,
			serverLogPath: unclosedTupleLog,
			write: (chunk) => tupleChunks.push(chunk),
		});
		const tupleOut = tupleChunks.join("");
		assert.equal(tupleOut.includes("SUPERSECRET_UNCLOSED"), false);
		assert.equal(tupleOut.includes("[REDACTED]"), true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
