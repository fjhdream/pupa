import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createLogger } from "../../src/runtime/log.ts";
import { startServer } from "../../src/server/start.ts";
import { benchRunners } from "./bench-runner.ts";

const parseNonNegativeInt = (
	raw: string | undefined,
	fallback: number,
	label: string,
): number => {
	if (raw === undefined || raw.trim() === "") return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < 0) {
		throw new Error(
			`Invalid ${label}: "${raw}" (expected non-negative integer).`,
		);
	}
	return value;
};

const { values: given } = parseArgs({
	options: {
		"data-dir": { type: "string" },
		"web-dir": { type: "string" },
		"database-url": { type: "string" },
		port: { type: "string" },
		steps: { type: "string" },
		"interval-ms": { type: "string" },
		log: { type: "boolean", default: false },
	},
});

const databaseUrl = (
	given["database-url"] ??
	process.env.DATABASE_URL ??
	""
).trim();
if (databaseUrl === "") {
	process.stderr.write(
		"Missing DATABASE_URL (pass via environment or --database-url).\n",
	);
	process.exit(1);
}

const webRoot =
	given["web-dir"] ??
	process.env.PUPA_BENCH_WEB_DIR ??
	fileURLToPath(new URL("../../dist/web", import.meta.url));
const indexHtml = join(webRoot, "index.html");
if (!existsSync(indexHtml)) {
	process.stderr.write(
		`Missing production web build at ${indexHtml}. Run "pnpm build" first.\n`,
	);
	process.exit(1);
}

const port = parseNonNegativeInt(given.port ?? process.env.PORT, 0, "PORT");
const steps = parseNonNegativeInt(
	given.steps ?? process.env.PUPA_BENCH_STEPS,
	180,
	"steps",
);
const intervalMs = parseNonNegativeInt(
	given["interval-ms"] ?? process.env.PUPA_BENCH_INTERVAL_MS,
	4,
	"interval-ms",
);

const givenDataDir = given["data-dir"] ?? process.env.PUPA_DATA_DIR;
const createdTempDir = givenDataDir === undefined || givenDataDir.trim() === "";
const dataDir = createdTempDir
	? mkdtempSync(join(tmpdir(), "pupa-bench-server-"))
	: givenDataDir;

const log =
	given.log || process.env.PUPA_BENCH_LOG === "1"
		? createLogger((line) => {
				process.stderr.write(`${line}\n`);
			})
		: createLogger(() => {});

const cleanupTempDir = () => {
	if (createdTempDir) {
		rmSync(dataDir, { recursive: true, force: true });
	}
};

let server: Awaited<ReturnType<typeof startServer>>;
try {
	server = await startServer({
		dataDir,
		mode: {
			kind: "shared",
			databaseUrl,
			host: "127.0.0.1",
			publicUrl: undefined,
		},
		port,
		runners: benchRunners({ steps, intervalMs }),
		web: { root: webRoot },
		log,
	});
} catch (error) {
	cleanupTempDir();
	throw error;
}

process.stdout.write(
	`${JSON.stringify({ url: server.url, pid: process.pid })}\n`,
);

let stopping = false;
const stop = async () => {
	if (stopping) return;
	stopping = true;
	try {
		await server.close();
	} finally {
		cleanupTempDir();
	}
	process.exit(0);
};

process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());
