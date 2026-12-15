import { execFileSync } from "node:child_process";
import { chmodSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface InstallGitHooksOptions {
	readonly repoRoot?: string;
	readonly env?: NodeJS.ProcessEnv;
}

export interface InstallGitHooksResult {
	readonly status: "installed" | "unchanged" | "skipped-ci" | "skipped-no-git";
	readonly hooksPath?: string;
}

const HOOK_FILES = ["pre-commit", "pre-push"] as const;
const TARGET_HOOKS_PATH = ".githooks";

function isTruthyCi(env: NodeJS.ProcessEnv): boolean {
	const raw = env.CI;
	if (raw === undefined) {
		return false;
	}
	const normalized = raw.trim().toLowerCase();
	return normalized !== "" && normalized !== "0" && normalized !== "false";
}

function readLocalHooksPath(repoRoot: string): string | undefined {
	try {
		return execFileSync(
			"git",
			["config", "--local", "--get", "core.hooksPath"],
			{
				cwd: repoRoot,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			},
		).trim();
	} catch {
		// git config exits 1 when core.hooksPath is not set locally.
		return undefined;
	}
}

function ensureHooksExecutable(repoRoot: string): void {
	const hooksDir = join(repoRoot, TARGET_HOOKS_PATH);
	for (const name of HOOK_FILES) {
		const hookFile = join(hooksDir, name);
		if (existsSync(hookFile)) {
			chmodSync(hookFile, 0o755);
		}
	}
}

export function installGitHooks(
	options?: InstallGitHooksOptions,
): InstallGitHooksResult {
	const env = options?.env ?? process.env;
	if (isTruthyCi(env)) {
		return { status: "skipped-ci" };
	}

	const repoRoot =
		options?.repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
	if (!existsSync(join(repoRoot, ".git"))) {
		return { status: "skipped-no-git" };
	}

	ensureHooksExecutable(repoRoot);

	const current = readLocalHooksPath(repoRoot);
	if (current === TARGET_HOOKS_PATH) {
		return { status: "unchanged", hooksPath: TARGET_HOOKS_PATH };
	}

	execFileSync(
		"git",
		["config", "--local", "core.hooksPath", TARGET_HOOKS_PATH],
		{
			cwd: repoRoot,
			stdio: ["ignore", "ignore", "pipe"],
		},
	);
	return { status: "installed", hooksPath: TARGET_HOOKS_PATH };
}

function isMainModule(): boolean {
	const entry = process.argv[1];
	if (entry === undefined) {
		return false;
	}
	return import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (isMainModule()) {
	const result = installGitHooks();
	if (result.status === "installed") {
		console.log(`setup-hooks: set core.hooksPath to ${result.hooksPath}`);
	} else if (result.status === "unchanged") {
		console.log(`setup-hooks: core.hooksPath already ${result.hooksPath}`);
	}
}
