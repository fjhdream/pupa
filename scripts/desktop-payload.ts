import { execFileSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	readdirSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import manifest from "../package.json" with { type: "json" };
import { closureOf, repo, toRepoPath } from "./import-graph.ts";

export const compileDesktop = (dir: string, extraEntry?: string) => {
	if (readdirSync(dir).length)
		throw new Error(`Expected an empty directory: ${dir}`);
	execFileSync(
		process.execPath,
		[
			join(repo, "node_modules/typescript/bin/tsc"),
			"--ignoreConfig",
			"--noCheck",
			"--module",
			"NodeNext",
			"--target",
			"ESNext",
			"--verbatimModuleSyntax",
			"--rewriteRelativeImportExtensions",
			"--rootDir",
			".",
			"--outDir",
			resolve(dir),
			manifest.main,
			...(extraEntry ? [extraEntry] : []),
		],
		{ cwd: repo, stdio: "inherit" },
	);
	const main = manifest.main.replace(/\.ts$/, ".js");
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({ ...manifest, main }),
	);
	const hookSources = [
		...closureOf(join(repo, "src/runtime/runners/confine-hook.ts")),
	].map(toRepoPath);
	for (const file of [
		...hookSources,
		"packages/contract/package.json",
		"src/desktop/app-icon.svg",
		"src/desktop/preload.cjs",
	]) {
		cpSync(join(repo, file), join(dir, file));
	}
};

// Development and benchmarks reuse the checkout's pnpm workspace dependencies.
export const buildDesktop = (dir: string, extraEntry?: string) => {
	compileDesktop(dir, extraEntry);
	mkdirSync(join(dir, "dist"));
	for (const path of [
		"node_modules",
		"packages/contract/node_modules",
		"dist/web",
	]) {
		symlinkSync(join(repo, path), join(dir, path), "dir");
	}
};

// The payload installs only what the server and the desktop app run. The page
// is already built into dist/web, so the web package and its dependencies stay
// out of the payload's workspace and lockfile. The workspace file also makes
// the payload its own workspace root, so pnpm does not climb into the
// checkout it was built in.
export const payloadWorkspace = "packages:\n  - packages/*\n";

export const withoutImporter = (lockfile: string, importer: string) => {
	const kept: string[] = [];
	let skipping = false;
	for (const line of lockfile.split("\n")) {
		if (line === `  ${importer}:`) {
			skipping = true;
			continue;
		}
		if (skipping && /^ {0,2}\S/.test(line)) skipping = false;
		if (!skipping) kept.push(line);
	}
	return kept.join("\n");
};
