import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { createLogger } from "../runtime/log.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import { startServer } from "./start.ts";
import { createTestDatabase } from "./test-postgres.ts";

const entry = fileURLToPath(new URL("./main.ts", import.meta.url));
const tempDirs: string[] = [];
const tempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-main-test-"));
	tempDirs.push(dir);
	return dir;
};
after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const LogLine = z.object({ level: z.string(), event: z.string() });

const runEntry = async (environment: Record<string, string>) => {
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
		env: { ...inherited, PUPA_DATA_DIR: tempDir(), ...environment },
		stdio: ["ignore", "ignore", "pipe"],
		timeout: 10_000,
	});
	let printed = "";
	child.stderr.on("data", (chunk: Buffer) => {
		printed += chunk.toString();
	});
	const [code] = await once(child, "close");
	return { code, lines: printed.trim().split("\n") };
};

const databaseUrl = "postgres://pupa:pupa@127.0.0.1:5432/pupa";

test("a missing DATABASE_URL ends the start with one line that names the variable", async () => {
	const { code, lines } = await runEntry({});

	assert.equal(code, 1);
	assert.equal(lines.length, 1);
	const line = LogLine.extend({ hint: z.string() }).parse(
		JSON.parse(lines[0] ?? ""),
	);
	assert.equal(line.event, "server.invalid_config");
	assert.match(line.hint, /DATABASE_URL/);
	assert.match(line.hint, /pnpm local/);
});

test("an invalid PORT ends the start with one line that names the variable", async () => {
	const { code, lines } = await runEntry({
		PORT: "not-a-port",
		DATABASE_URL: databaseUrl,
	});

	assert.equal(code, 1);
	assert.equal(lines.length, 1);
	const line = LogLine.extend({ hint: z.string() }).parse(
		JSON.parse(lines[0] ?? ""),
	);
	assert.equal(line.event, "server.invalid_config");
	assert.match(line.hint, /PORT/);
});

test("a taken port ends the start with one line that names the port", async (t) => {
	const holder = await startServer({
		dataDir: tempDir(),
		mode: {
			kind: "shared",
			databaseUrl: await createTestDatabase(),
			host: "127.0.0.1",
			publicUrl: undefined,
		},
		port: 0,
		runners: { "claude-code": createScriptedRunner() },
		log: createLogger(() => {}),
	});
	t.after(() => holder.close());
	const port = new URL(holder.url).port;

	const { code, lines } = await runEntry({
		PORT: port,
		DATABASE_URL: await createTestDatabase(),
	});

	assert.equal(code, 1);
	assert.equal(lines.length, 1);
	const line = LogLine.extend({ port: z.number() }).parse(
		JSON.parse(lines[0] ?? ""),
	);
	assert.equal(line.event, "server.port_in_use");
	assert.equal(line.port, Number(port));
});
