import { globSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defineConfig } from "@playwright/test";
import { e2e } from "./e2e/contract.ts";
import {
	contractHeader,
	contractQuery,
	contractVersion,
} from "./packages/contract/src/version.ts";
import { paths } from "./packages/contract/src/web-api.ts";
import { balancedShard, ciTestDurations } from "./scripts/ci-shards.ts";

const live = process.env.PUPA_E2E === "live";
const shard = process.env.PUPA_E2E_SHARD;
if (shard && (live || process.env.PUPA_E2E_SPECS)) {
	throw new Error("PUPA_E2E_SHARD applies only to the current scripted suite.");
}
if (shard && process.argv.some((arg) => /^--shard(?:=|$)/.test(arg))) {
	throw new Error("Use PUPA_E2E_SHARD without Playwright --shard.");
}
const scriptedFiles = shard
	? balancedShard(globSync("e2e/**/*.spec.ts"), ciTestDurations.e2e, shard).map(
			(file) => new RegExp(`^${RegExp.escape(resolve(file))}$`),
		)
	: "*.spec.ts";
const port =
	process.env.PUPA_E2E_PORT ?? String(live ? e2e.livePort : e2e.scriptedPort);
const baseURL = `http://127.0.0.1:${port}`;

const liveDataDir = () => {
	const inherited = process.env.PUPA_E2E_DATA_DIR;
	if (inherited !== undefined) return inherited;
	const created = mkdtempSync(join(tmpdir(), "pupa-e2e-live-"));
	process.env.PUPA_E2E_DATA_DIR = created;
	return created;
};

const server: { command: string; env: Record<string, string> } = live
	? {
			command: "node src/server/main.ts",
			env: { PORT: port, PUPA_DATA_DIR: liveDataDir() },
		}
	: { command: "node e2e/serve.ts", env: { PORT: port } };

export default defineConfig({
	// pnpm e2e:skew runs an earlier release's specs against this server.
	testDir: process.env.PUPA_E2E_SPECS ?? "e2e",
	timeout: live ? 300_000 : 30_000,
	expect: { timeout: 10_000 },
	workers: 1,
	fullyParallel: false,
	forbidOnly: true,
	retries: 0,
	reporter: [["list"]],
	outputDir: "test-results",
	use: {
		baseURL,
		channel: "chrome",
		extraHTTPHeaders: { [contractHeader]: String(contractVersion.web) },
		headless: true,
		locale: "zh-CN",
		reducedMotion: "reduce",
		viewport: { width: 1280, height: 820 },
		trace: "retain-on-failure",
	},
	projects: [
		{ name: "first-run", testMatch: "first-run.setup.ts" },
		{
			name: live ? "live" : "scripted",
			testMatch: live ? "acceptance.spec.ts" : scriptedFiles,
			dependencies: ["first-run"],
			use: { storageState: e2e.anaState },
		},
	],
	webServer: {
		...server,
		// Versioned, so the probe still counts once old pages are refused.
		url: `${baseURL}${paths.session}?${contractQuery}=${contractVersion.web}`,
		reuseExistingServer: false,
		gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
		stdout: "ignore",
		stderr: "pipe",
		timeout: 30_000,
	},
});
