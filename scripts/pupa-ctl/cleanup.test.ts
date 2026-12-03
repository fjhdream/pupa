import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { chromium } from "@playwright/test";
import {
	repoRoot,
	SessionRecord,
	sessionDir,
	sessionFile,
	stopPostgresProcess,
} from "./session.ts";

const run = promisify(execFile);

const runCtl = async (args: string[], env?: Record<string, string>) => {
	try {
		const result = await run(
			process.execPath,
			["scripts/pupa-ctl.ts", ...args],
			{
				cwd: repoRoot,
				env: { ...process.env, ...env },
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

const freePort = () =>
	new Promise<number>((resolve, reject) => {
		const probe = createTcpServer();
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address();
			probe.close(() =>
				typeof address === "object" && address !== null
					? resolve(address.port)
					: reject(new Error("Could not find a free port.")),
			);
		});
	});

const assertPidDead = (pid: number) => {
	assert.throws(
		() => process.kill(pid, 0),
		(error: unknown) =>
			error instanceof Error && "code" in error && error.code === "ESRCH",
	);
};

test("stopPostgresProcess refuses non-pupa-postgres dirs and non-postgres PIDs", async () => {
	const decoy = mkdtempSync(join(tmpdir(), "pupa-decoy-"));
	const marker = join(decoy, "keep.txt");
	writeFileSync(marker, "keep");
	const symlink = join(
		tmpdir(),
		`pupa-postgres-link-${randomBytes(4).toString("hex")}`,
	);
	symlinkSync(decoy, symlink);
	try {
		assert.equal(await stopPostgresProcess(process.pid, decoy), false);
		assert.equal(existsSync(marker), true);

		const traversal = join(
			tmpdir(),
			`pupa-postgres-${randomBytes(4).toString("hex")}`,
			"..",
			basename(decoy),
		);
		assert.equal(await stopPostgresProcess(process.pid, traversal), false);
		assert.equal(existsSync(marker), true);

		assert.equal(await stopPostgresProcess(process.pid, symlink), false);
		assert.equal(existsSync(marker), true);

		assert.equal(await stopPostgresProcess(undefined, "/"), false);
		assert.equal(await stopPostgresProcess(process.pid, undefined), false);
	} finally {
		rmSync(symlink, { force: true });
		rmSync(decoy, { recursive: true, force: true });
	}
});

test("stopPostgresProcess stops an orphaned embedded postgres after SIGKILL", async () => {
	const child = spawn(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
			import { createTestDatabase, testPostgresInfo } from "./src/server/test-postgres.ts";
			await createTestDatabase();
			process.stdout.write(JSON.stringify(testPostgresInfo()) + "\\n");
			setInterval(() => {}, 10_000);
			`,
		],
		{
			cwd: repoRoot,
			env: { ...process.env, DATABASE_URL: "", PUPA_TEST_ADMIN_URL: "" },
			stdio: ["ignore", "pipe", "pipe"],
		},
	);

	let info: { pid: number | null; databaseDir: string } | undefined;
	try {
		info = await new Promise<{ pid: number | null; databaseDir: string }>(
			(resolve, reject) => {
				let stdout = "";
				let stderr = "";
				child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
					stdout += chunk;
					const newline = stdout.indexOf("\n");
					if (newline !== -1) {
						try {
							resolve(
								JSON.parse(stdout.slice(0, newline)) as {
									pid: number | null;
									databaseDir: string;
								},
							);
						} catch (error) {
							reject(error);
						}
					}
				});
				child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
					stderr += chunk;
				});
				child.once("exit", (code) => {
					reject(new Error(`child exited (${code}): ${stderr}`));
				});
			},
		);

		child.kill("SIGKILL");
		await new Promise<void>((resolve) => child.once("exit", () => resolve()));

		assert.ok(info.pid !== null && info.pid > 0, "expected postmaster pid");
		assert.equal(existsSync(info.databaseDir), true);
		process.kill(info.pid, 0);

		const stopped = await stopPostgresProcess(info.pid, info.databaseDir);
		assert.equal(stopped, true);
		assertPidDead(info.pid);
		assert.equal(existsSync(info.databaseDir), false);
	} finally {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL");
		}
		if (info !== undefined) {
			await stopPostgresProcess(info.pid ?? undefined, info.databaseDir);
		}
	}
});

test("pupa-ctl refuses conflicting --prod, --url, and --cdp flags", async () => {
	const bothAttach = await runCtl([
		"info",
		"--url",
		"http://127.0.0.1:8787",
		"--cdp",
		"http://127.0.0.1:9222",
	]);
	assert.equal(bothAttach.code, 1);
	assert.match(bothAttach.stderr, /either --url or --cdp/);

	const prodWithUrl = await runCtl([
		"info",
		"--prod",
		"--url",
		"http://127.0.0.1:8787",
	]);
	assert.equal(prodWithUrl.code, 1);
	assert.match(prodWithUrl.stderr, /--prod/);

	const prodWithCdp = await runCtl([
		"info",
		"--prod",
		"--cdp",
		"http://127.0.0.1:9222",
	]);
	assert.equal(prodWithCdp.code, 1);
	assert.match(prodWithCdp.stderr, /--prod/);
});

test("managed --prod session serves dist/web without Vite and cleanup terminates postgres", async () => {
	if (!existsSync(join(repoRoot, "dist/web/index.html"))) {
		await run("pnpm", ["build"], { cwd: repoRoot });
	}
	const session = `prod-${randomBytes(4).toString("hex")}`;
	const isolatedEnv = { DATABASE_URL: "", PUPA_TEST_ADMIN_URL: "" };
	let postgresPid: number | undefined;
	let postgresDir: string | undefined;

	try {
		const infoResult = await runCtl(
			["info", "--json", "--session", session, "--prod"],
			isolatedEnv,
		);
		assert.equal(infoResult.code, 0, infoResult.stderr);
		const info = JSON.parse(infoResult.stdout) as {
			target: { kind: string; web?: string };
			pids: {
				daemon: number;
				server: number | null;
				vite: number | null;
				postgres: number | null;
			};
		};
		assert.equal(info.target.kind, "managed");
		assert.equal(info.target.web, "prod");
		assert.equal(info.pids.vite, null);
		assert.ok(
			typeof info.pids.postgres === "number" && info.pids.postgres > 0,
			`expected numeric postgres pid, got ${String(info.pids.postgres)}`,
		);

		const record = SessionRecord.parse(
			JSON.parse(readFileSync(sessionFile(session), "utf8")),
		);
		postgresPid = record.postgresPid;
		postgresDir = record.postgresDir;
		assert.equal(postgresPid, info.pids.postgres);
		assert.ok(postgresDir !== undefined && existsSync(postgresDir));
		process.kill(postgresPid, 0);

		const doctorResult = await runCtl(
			["doctor", "--json", "--session", session],
			isolatedEnv,
		);
		assert.equal(doctorResult.code, 0, doctorResult.stderr);
		const doctor = JSON.parse(doctorResult.stdout) as {
			ok: boolean;
			checks: { name: string; ok: boolean }[];
		};
		assert.equal(doctor.ok, true);
		assert.equal(
			doctor.checks.some((check) => check.name === "vite"),
			false,
		);
		assert.equal(
			doctor.checks.some((check) => check.name === "postgres" && check.ok),
			true,
		);

		const dryRunResult = await runCtl(
			["cleanup", "--dry-run", "--session", session],
			isolatedEnv,
		);
		assert.equal(dryRunResult.code, 0, dryRunResult.stderr);
		const dryRun = JSON.parse(dryRunResult.stdout) as {
			postgresPid?: number;
			postgresDir?: string;
		};
		assert.equal(dryRun.postgresPid, postgresPid);
		assert.equal(dryRun.postgresDir, postgresDir);

		const scriptResult = await runCtl(
			[
				"eval",
				"--session",
				session,
				'[...document.scripts].map((s) => s.getAttribute("src") ?? "")',
			],
			isolatedEnv,
		);
		assert.equal(scriptResult.code, 0, scriptResult.stderr);
		const scripts = JSON.parse(scriptResult.stdout) as string[];
		assert.equal(
			scripts.some((src) => /^\/assets\/index-[^/]+\.js$/.test(src)),
			true,
			`expected built bundle script, got ${JSON.stringify(scripts)}`,
		);
		assert.equal(
			scripts.some(
				(src) => src.includes("@vite/client") || src.includes("/src/main.tsx"),
			),
			false,
		);

		const cleanResult = await runCtl(
			["cleanup", "--session", session],
			isolatedEnv,
		);
		assert.equal(cleanResult.code, 0, cleanResult.stderr);
		assertPidDead(postgresPid);
		assert.equal(existsSync(postgresDir), false);
	} finally {
		await runCtl(["cleanup", "--session", session], isolatedEnv);
		if (postgresPid !== undefined || postgresDir !== undefined) {
			await stopPostgresProcess(postgresPid, postgresDir);
		}
		rmSync(sessionDir(session), { recursive: true, force: true });
	}
});

test("cdp attach keeps existing page, includes window.__pupaPerf, and disconnects cleanly", async () => {
	const session = `cdp-${randomBytes(4).toString("hex")}`;
	const httpPort = await freePort();
	const cdpPort = await freePort();
	const server = createHttpServer((_request, response) => {
		response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		response.end(`<!doctype html>
<html>
  <head><title>CDP Target</title></head>
  <body>
    <h1>CDP Page</h1>
    <script>
      window.__pupaPerf = { snapshot: () => ({ source: "cdp-test", count: 3 }) };
    </script>
  </body>
</html>`);
	});
	await new Promise<void>((resolve) =>
		server.listen(httpPort, "127.0.0.1", () => resolve()),
	);
	const externalBrowser = await chromium.launch({
		channel: "chrome",
		headless: true,
		args: [`--remote-debugging-port=${cdpPort}`],
	});

	try {
		const externalContext = await externalBrowser.newContext();
		const externalPage = await externalContext.newPage();
		const initialUrl = `http://127.0.0.1:${httpPort}/room/keep-me`;
		await externalPage.goto(initialUrl);

		const cdpUrl = `http://127.0.0.1:${cdpPort}`;
		const infoResult = await runCtl([
			"info",
			"--json",
			"--session",
			session,
			"--cdp",
			cdpUrl,
		]);
		assert.equal(infoResult.code, 0, infoResult.stderr);
		const info = JSON.parse(infoResult.stdout) as {
			target: { kind: string; cdpUrl?: string };
			appUrl: string;
			pids: {
				server: number | null;
				vite: number | null;
				postgres: number | null;
			};
			page: { route: string; heading: string | null };
		};
		assert.equal(info.target.kind, "cdp");
		assert.equal(info.target.cdpUrl, cdpUrl);
		assert.equal(info.appUrl, `http://127.0.0.1:${httpPort}`);
		assert.equal(info.pids.server, null);
		assert.equal(info.pids.vite, null);
		assert.equal(info.pids.postgres, null);
		assert.equal(info.page.route, "/room/keep-me");
		assert.equal(info.page.heading, "CDP Page");

		const metricsResult = await runCtl([
			"perf-metrics",
			"--json",
			"--session",
			session,
		]);
		assert.equal(metricsResult.code, 0, metricsResult.stderr);
		const metrics = JSON.parse(metricsResult.stdout) as {
			pupaPerf?: { source: string; count: number };
		};
		assert.deepEqual(metrics.pupaPerf, { source: "cdp-test", count: 3 });

		const cleanResult = await runCtl(["cleanup", "--session", session]);
		assert.equal(cleanResult.code, 0, cleanResult.stderr);
		assert.equal(externalBrowser.isConnected(), true);
		assert.equal(externalPage.url(), initialUrl);
	} finally {
		await runCtl(["cleanup", "--session", session]);
		await externalBrowser.close().catch(() => undefined);
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(sessionDir(session), { recursive: true, force: true });
	}
});
