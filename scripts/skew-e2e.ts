// Runs an earlier release's page and its e2e/skew.spec.ts against this
// checkout's server, the way an unrefreshed tab meets an upgraded server.
//   pnpm e2e:skew [--base <git ref>]   (default origin/main)
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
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
const vite = join(repo, "web", "node_modules", "vite", "bin", "vite.js");
execFileSync(process.execPath, [vite, "build", "--logLevel", "warn"], {
	cwd: ownPackage ? join(tree, "web") : tree,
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
