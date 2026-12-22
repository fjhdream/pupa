import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function git(dir: string, ...args: readonly string[]): string {
	return execFileSync("git", ["-C", dir, ...args], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: {
			PATH: process.env.PATH,
			HOME: dir,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_AUTHOR_NAME: "Pupa Test",
			GIT_AUTHOR_EMAIL: "test@pupa.invalid",
			GIT_COMMITTER_NAME: "Pupa Test",
			GIT_COMMITTER_EMAIL: "test@pupa.invalid",
		},
	}).trim();
}

export function commitFile(repository: string, name: string, text: string) {
	writeFileSync(join(repository, name), text);
	git(repository, "add", name);
	git(repository, "commit", "--quiet", "-m", `Change ${name}`);
}

// A repository on branch `main` with one commit, to clone from.
export function createOrigin(dir: string): string {
	mkdirSync(dir, { recursive: true });
	git(dir, "init", "--quiet", "--initial-branch=main");
	commitFile(dir, "index.ts", "export const version = 1;\n");
	return dir;
}
