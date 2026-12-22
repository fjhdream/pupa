import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { UnpushedWork } from "../../packages/contract/src/workspaces.ts";
import { isGitRepository } from "../runtime/git-repositories.ts";

const run = promisify(execFile);

const maxRepositories = 10;
// A branch that was never pushed counts from its first commit. This keeps a
// long history from taking long, so this number means "this many or more".
const maxCommits = 1_000;
const searchMs = 2_000;
const gitMs = 3_000;

const skippedDirectories = new Set([".git", "node_modules", ".pupa-scratch"]);

async function findRepositories(
	rootPath: string,
	signal: AbortSignal,
): Promise<string[]> {
	const found: string[] = [];
	const waiting = ["."];
	for (const path of waiting) {
		if (signal.aborted || found.length === maxRepositories) break;
		const dir = join(rootPath, path);
		const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
		if (isGitRepository(dir)) found.push(path);
		for (const entry of entries) {
			if (!entry.isDirectory() || skippedDirectories.has(entry.name)) continue;
			// The inbox holds what others published, not work of this run.
			if (path === "." && entry.name === "inbox") continue;
			waiting.push(path === "." ? entry.name : `${path}/${entry.name}`);
		}
	}
	return found;
}

// The agent can write everything in the repository, its config included, and
// this runs outside the agent's sandbox. So it only uses commands that read
// commits and refs, and it closes the one way those start a program: fetching
// objects a partial clone left out.
async function readGit(
	repositoryPath: string,
	args: readonly string[],
	signal: AbortSignal,
): Promise<string> {
	const { stdout } = await run(
		"git",
		[
			"--no-pager",
			// Named outright, or git would go on to a repository further up.
			`--git-dir=${join(repositoryPath, ".git")}`,
			"-c",
			"core.fsmonitor=false",
			"-c",
			"core.hooksPath=/dev/null",
			...args,
		],
		{
			env: {
				PATH: process.env.PATH,
				HOME: process.env.HOME,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_NO_LAZY_FETCH: "1",
				// Git before 2.45 does not know the line above.
				GIT_ALLOW_PROTOCOL: "none",
			},
			signal,
			killSignal: "SIGKILL",
		},
	);
	return stdout.trim();
}

async function unpushedIn(
	rootPath: string,
	path: string,
	signal: AbortSignal,
): Promise<UnpushedWork> {
	const repositoryPath = join(rootPath, path);
	try {
		const [branch, commits] = await Promise.all([
			readGit(repositoryPath, ["symbolic-ref", "--short", "HEAD"], signal),
			readGit(
				repositoryPath,
				[
					"rev-list",
					"--count",
					`--max-count=${maxCommits}`,
					"HEAD",
					"--not",
					"--remotes",
					"--",
				],
				signal,
			),
		]);
		return UnpushedWork.parse([
			{ path, branch: branch.slice(0, 200), commits: Number(commits) },
		]);
	} catch {
		// Nothing unpushed, no branch checked out, no commit yet, or not readable
		// in time.
		return [];
	}
}

export async function unpushedWork(
	rootPath: string,
	signal: AbortSignal,
): Promise<UnpushedWork | undefined> {
	const repositories = await findRepositories(
		rootPath,
		AbortSignal.any([signal, AbortSignal.timeout(searchMs)]),
	);
	const gitSignal = AbortSignal.any([signal, AbortSignal.timeout(gitMs)]);
	const unpushed = (
		await Promise.all(
			repositories.map((path) => unpushedIn(rootPath, path, gitSignal)),
		)
	).flat();
	return unpushed.length === 0 ? undefined : unpushed;
}
