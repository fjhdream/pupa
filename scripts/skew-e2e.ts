// Runs an earlier release's page and its e2e/skew.spec.ts against this
// checkout's server, the way an unrefreshed tab meets an upgraded server.
// When the earlier release is below oldestMajor.web, verifies that the built
// earlier page receives 426 client_outdated and renders the refresh prompt.
//   pnpm e2e:skew [--base <git ref>]   (default origin/main)
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "@playwright/test";
import { e2e } from "../e2e/contract.ts";
import {
	contractQuery,
	contractVersion,
	defaultWindows,
	formatVersion,
	oldestMajor,
	skewOf,
	version,
} from "../packages/contract/src/version.ts";
import { paths } from "../packages/contract/src/web-api.ts";

const repo = fileURLToPath(new URL("..", import.meta.url));
const { values } = parseArgs({
	options: { base: { type: "string", default: "origin/main" } },
});
const git = (...args: string[]) =>
	execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

const baseWebVersionOf = (treeRoot: string) => {
	const file = join(treeRoot, "packages", "contract", "src", "version.ts");
	if (!existsSync(file)) return version("1.0.0");
	const text = readFileSync(file, "utf8");
	const match = /\bweb:\s*"(\d+\.\d+\.\d+)"/.exec(text);
	return match?.[1] === undefined ? version("1.0.0") : version(match[1]);
};

const waitForServer = async (probeUrl: string, exited: Promise<number>) => {
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		try {
			const response = await fetch(probeUrl);
			if (response.ok) return;
		} catch {}
		const ended = await Promise.race([
			exited.then((code) => code),
			delay(100).then(() => undefined),
		]);
		if (ended !== undefined) {
			throw new Error(`e2e/serve.ts exited with code ${ended} before ready.`);
		}
	}
	throw new Error(`Timed out waiting for ${probeUrl}.`);
};

const verifyOutdatedPage = async (webDir: string, baseLabel: string) => {
	const port = String(e2e.scriptedPort);
	const baseUrl = `http://127.0.0.1:${port}`;
	const probeUrl = `${baseUrl}${paths.session}?${contractQuery}=${contractVersion.web}`;
	const child = spawn(process.execPath, [join(repo, "e2e", "serve.ts")], {
		cwd: repo,
		env: { ...process.env, PORT: port, PUPA_E2E_WEB_DIR: webDir },
		stdio: ["ignore", "ignore", "inherit"],
	});
	const exited = new Promise<number>((resolve) => {
		child.once("exit", (code) => resolve(code ?? 1));
	});
	try {
		await waitForServer(probeUrl, exited);
		const browser = await chromium.launch({
			channel: "chrome",
			headless: true,
		});
		try {
			const context = await browser.newContext({ locale: "zh-CN" });
			const page = await context.newPage();
			const sessionResponse = page.waitForResponse((response) =>
				response.url().startsWith(`${baseUrl}${paths.session}`),
			);
			await page.goto(baseUrl);
			const res = await sessionResponse;
			assert.equal(res.status(), 426, `${baseLabel} must get HTTP 426`);
			const payload = (await res.json()) as {
				error?: { code?: string };
			};
			assert.equal(payload.error?.code, "client_outdated");
			const notice = page.getByRole("region", { name: "Pupa 已经更新" });
			await notice.waitFor({ state: "visible", timeout: 10_000 });
			await notice
				.getByRole("button", { name: "刷新页面" })
				.waitFor({ state: "visible", timeout: 10_000 });
			process.stdout.write(
				`${baseLabel} received 426 client_outdated and rendered the refresh prompt.\n`,
			);
		} finally {
			await browser.close();
		}
	} finally {
		child.kill("SIGTERM");
		await Promise.race([exited, delay(10_000)]);
		if (child.exitCode === null) child.kill("SIGKILL");
	}
};

const sha = git("rev-parse", "--verify", `${values.base}^{commit}`);
// Under web/, so the release's page resolves React and Vite from this
// checkout's web/node_modules, and its specs reach the root node_modules.
const tree = join(repo, "web", ".skew", sha.slice(0, 12));
rmSync(tree, { recursive: true, force: true });
mkdirSync(tree, { recursive: true });
const wanted = [
	"src",
	"web",
	"packages",
	"e2e",
	"vite.config.ts",
	"vite.proxy.ts",
];
const present = git("ls-tree", "--name-only", sha)
	.split("\n")
	.filter((name) => wanted.includes(name));
execFileSync(
	"sh",
	["-c", `git archive "${sha}" ${present.join(" ")} | tar -x -C "${tree}"`],
	{ cwd: repo, stdio: "inherit" },
);

const spec = join(tree, "e2e", "skew.spec.ts");
if (!existsSync(spec)) {
	process.stdout.write(
		`${values.base} (${sha.slice(0, 12)}) has no e2e/skew.spec.ts, so there is no earlier page to test yet. Skipping.\n`,
	);
	process.exit(0);
}

// A release with the web package builds from web/, linked to its own
// contract. An older release keeps the page in src/web with the config at
// its root.
const ownPackage = existsSync(join(tree, "web", "package.json"));
if (ownPackage) {
	mkdirSync(join(tree, "web", "node_modules", "@pupa"), { recursive: true });
	symlinkSync(
		join(tree, "packages", "contract"),
		join(tree, "web", "node_modules", "@pupa", "contract"),
	);
}
// Contract's own dependencies (such as mdast-util-from-markdown) live in
// packages/contract/node_modules under pnpm's strict isolation, not in web/.
const contractModules = join(repo, "packages", "contract", "node_modules");
if (
	existsSync(join(tree, "packages", "contract")) &&
	existsSync(contractModules) &&
	!existsSync(join(tree, "packages", "contract", "node_modules"))
) {
	symlinkSync(
		contractModules,
		join(tree, "packages", "contract", "node_modules"),
	);
}
const vite = join(repo, "web", "node_modules", "vite", "bin", "vite.js");
execFileSync(process.execPath, [vite, "build", "--logLevel", "warn"], {
	cwd: ownPackage ? join(tree, "web") : tree,
	stdio: "inherit",
});

const baseWebVersion = baseWebVersionOf(tree);
if (skewOf(baseWebVersion, defaultWindows.web) === "client-too-old") {
	const label = `${values.base} (${sha.slice(0, 12)}, web ${formatVersion(baseWebVersion)} < oldestMajor.web ${oldestMajor.web})`;
	await verifyOutdatedPage(join(tree, "dist", "web"), label);
	process.exit(0);
}

const run = spawnSync(
	process.execPath,
	[
		join(repo, "node_modules", "@playwright", "test", "cli.js"),
		"test",
		"skew.spec.ts",
	],
	{
		cwd: repo,
		stdio: "inherit",
		env: {
			...process.env,
			PUPA_E2E_SPECS: join(tree, "e2e"),
			PUPA_E2E_WEB_DIR: join(tree, "dist", "web"),
		},
	},
);
process.exit(run.status ?? 1);
