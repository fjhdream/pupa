import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";
import { e2e } from "./e2e/contract.ts";

const live = process.env.PUPA_E2E === "live";
const port = String(live ? e2e.livePort : e2e.scriptedPort);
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
			env: {
				PORT: port,
				PUPA_DATA_DIR: liveDataDir(),
				PUPA_USER_NAME: "Operator",
			},
		}
	: { command: "node e2e/serve.ts", env: { PORT: port } };

export default defineConfig({
	testDir: "e2e",
	testMatch: live ? "acceptance.spec.ts" : "*.spec.ts",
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
		headless: true,
		locale: "zh-CN",
		reducedMotion: "reduce",
		viewport: { width: 1280, height: 820 },
		trace: "retain-on-failure",
	},
	webServer: {
		...server,
		url: `${baseURL}/api/deliveries`,
		reuseExistingServer: false,
		gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
		stdout: "ignore",
		stderr: "pipe",
		timeout: 30_000,
	},
});
