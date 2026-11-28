import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { paths, Session } from "../../packages/contract/src/web-api.ts";
import { createLogger } from "../runtime/log.ts";
import { openLocalDatabase } from "./database.ts";

const entry = fileURLToPath(new URL("./main.ts", import.meta.url));
const tempDirs: string[] = [];
const tempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-local-main-"));
	tempDirs.push(dir);
	return dir;
};
after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const LogLine = z.looseObject({ level: z.string(), event: z.string() });

const freePort = () =>
	new Promise<number>((resolve, reject) => {
		const probe = createServer();
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address();
			probe.close(() =>
				typeof address === "object" && address !== null
					? resolve(address.port)
					: reject(new Error("no port")),
			);
		});
	});

const launch = (environment: Record<string, string>) => {
	const inherited = Object.fromEntries(
		Object.entries(process.env).filter(
			([name]) =>
				name !== "PORT" &&
				name !== "DATABASE_URL" &&
				name !== "PUPA_TEST_ADMIN_URL" &&
				!name.startsWith("PUPA_"),
		),
	);
	const child = spawn(process.execPath, [entry], {
		env: { ...inherited, ...environment },
		stdio: ["ignore", "ignore", "pipe"],
	});
	let printed = "";
	child.stderr.on("data", (chunk: Buffer) => {
		printed += chunk.toString();
	});
	const lines = () =>
		printed
			.split("\n")
			.filter((line) => line.trim() !== "")
			.map((line) => LogLine.parse(JSON.parse(line)));
	return { child, lines, printed: () => printed };
};

const isAlive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

test("pnpm local's entry starts with no DATABASE_URL and logs a link that signs this computer's person in", async (t) => {
	const dataDir = tempDir();
	const running = launch({
		PUPA_DATA_DIR: dataDir,
		PORT: String(await freePort()),
	});
	t.after(() => {
		if (running.child.exitCode === null) running.child.kill("SIGKILL");
	});

	const until = Date.now() + 60_000;
	let opened: z.infer<typeof LogLine> | undefined;
	while (opened === undefined) {
		assert.ok(
			Date.now() < until && running.child.exitCode === null,
			`the entry did not log local.open: ${running.printed()}`,
		);
		opened = running.lines().find((line) => line.event === "local.open");
		await sleep(50);
	}
	const link = new URL(z.string().parse(opened.url));
	assert.equal(link.hostname, "127.0.0.1");
	assert.equal(link.pathname, "/enter");

	const entered = await fetch(link, { redirect: "manual" });
	assert.equal(entered.status, 302);
	const cookie = entered.headers.get("set-cookie")?.split(";")[0] ?? "";
	assert.match(cookie, /^pupa_session=pss_/);
	const session = Session.parse(
		await (
			await fetch(new URL(paths.session, link), { headers: { cookie } })
		).json(),
	);
	assert.ok(session.state === "signed-in");
	assert.equal(session.mode, "local");

	const postmaster = Number(
		readFileSync(join(dataDir, "postgres", "postmaster.pid"), "utf8").split(
			"\n",
		)[0],
	);
	running.child.kill("SIGTERM");
	const [code] = await once(running.child, "exit");
	assert.equal(code, 0);
	assert.equal(isAlive(postmaster), false);
	assert.equal(running.printed().includes("pmt_"), false);
});

const refusal = async (environment: Record<string, string>) => {
	const running = launch(environment);
	const [code] = await once(running.child, "exit");
	assert.equal(code, 1);
	const lines = running.lines();
	assert.equal(lines.length, 1, running.printed());
	return lines[0];
};

test("pnpm local's entry refuses a database URL with one line that names it", async () => {
	const line = await refusal({
		PUPA_DATA_DIR: tempDir(),
		DATABASE_URL: "postgres://pupa:pupa@127.0.0.1:5432/pupa",
	});
	assert.equal(line?.event, "local.invalid_config");
	assert.match(z.string().parse(line?.hint), /^DATABASE_URL must be unset/);
});

test("pnpm local's entry refuses a data folder another Pupa is using", async (t) => {
	const dataDir = tempDir();
	const holder = await openLocalDatabase({
		dataDir,
		log: createLogger(() => {}),
	});
	t.after(() => holder.stop());

	const line = await refusal({
		PUPA_DATA_DIR: dataDir,
		PORT: String(await freePort()),
	});
	assert.equal(line?.event, "local.data_in_use");
});
