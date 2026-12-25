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
import { closureOf } from "../src/runtime/import-closure.ts";
import { repo } from "./import-graph.ts";

// launchd starts it, and nothing the app imports reaches it.
const machineEntry = "src/machine/main.ts";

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
			machineEntry,
			...(extraEntry ? [extraEntry] : []),
		],
		{ cwd: repo, stdio: "inherit" },
	);
	const main = manifest.main.replace(/\.ts$/, ".js");
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({
			name: manifest.name,
			version: manifest.version,
			type: manifest.type,
			private: true,
			main,
		}),
	);
	const hookSources = closureOf(repo, "src/runtime/runners/confine-hook.ts");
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

export const payloadWorkspace = "packages:\n  - packages/*\n";

export function desktopLockfile(lockfile: string) {
	const kept: string[] = [];
	let skipping = false;
	for (const line of lockfile.split("\n")) {
		if (line === "  .:" || line === "  web:") {
			skipping = true;
			continue;
		}
		if (skipping && /^ {0,2}\S/.test(line)) skipping = false;
		if (!skipping) kept.push(line);
	}
	return kept.join("\n");
}
