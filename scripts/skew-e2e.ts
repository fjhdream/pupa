// Runs an earlier release's page and its e2e/skew.spec.ts against this
// checkout's server, the way an unrefreshed tab meets an upgraded server.
//   pnpm e2e:skew [--base <git ref>]   (default origin/main)
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const repo = fileURLToPath(new URL("..", import.meta.url));
const { values } = parseArgs({
	options: { base: { type: "string", default: "origin/main" } },
});
const git = (...args: string[]) =>
	execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

const sha = git("rev-parse", "--verify", `${values.base}^{commit}`);
// Inside the repository, so the release's imports resolve to this
// checkout's node_modules.
const tree = join(repo, ".skew", sha.slice(0, 12));
rmSync(tree, { recursive: true, force: true });
mkdirSync(tree, { recursive: true });
execFileSync(
	"sh",
	[
		"-c",
		`git archive "${sha}" src e2e vite.config.ts vite.proxy.ts | tar -x -C "${tree}"`,
	],
	{ cwd: repo, stdio: "inherit" },
);

const spec = join(tree, "e2e", "skew.spec.ts");
if (!existsSync(spec)) {
	process.stdout.write(
		`${values.base} (${sha.slice(0, 12)}) has no e2e/skew.spec.ts, so there is no earlier page to test yet. Skipping.\n`,
	);
	process.exit(0);
}

const vite = join(repo, "node_modules", "vite", "bin", "vite.js");
execFileSync(process.execPath, [vite, "build", "--logLevel", "warn"], {
	cwd: tree,
	stdio: "inherit",
});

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
