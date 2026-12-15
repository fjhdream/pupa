import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
import {
	contractHeader,
	contractVersion,
} from "../../../packages/contract/src/version.ts";

const url = process.env.PUPA_VERIFY_URL;
const artifacts = process.env.PUPA_VERIFY_ARTIFACTS;
const signedIn = process.env.PUPA_VERIFY_SIGN_IN;
if (url === undefined || artifacts === undefined || signedIn === undefined) {
	throw new Error("Run specs through `scripts/pupa-verify.ts drive`.");
}
const live = process.env.PUPA_VERIFY_MODE === "live";

export default defineConfig({
	testDir: fileURLToPath(new URL("../../..", import.meta.url)),
	testIgnore: ["**/node_modules/**", "**/dist/**"],
	outputDir: artifacts,
	timeout: live ? 300_000 : 60_000,
	expect: { timeout: 10_000 },
	workers: 1,
	fullyParallel: false,
	retries: 0,
	reporter: [["list"]],
	use: {
		baseURL: url,
		storageState: signedIn,
		channel: "chrome",
		extraHTTPHeaders: { [contractHeader]: String(contractVersion.web) },
		headless: true,
		locale: "zh-CN",
		reducedMotion: "reduce",
		viewport: { width: 1280, height: 820 },
		screenshot: "on",
		trace: "on",
	},
});
