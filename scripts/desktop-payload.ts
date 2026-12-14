import { execFileSync } from "node:child_process";
import {
	cpSync,
	globSync,
	mkdirSync,
	readdirSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import manifest from "../package.json" with { type: "json" };

const root = resolve(import.meta.dirname, "..");

export const compileDesktop = (dir: string, extraEntry?: string) => {
	if (readdirSync(dir).length)
		throw new Error(`Expected an empty directory: ${dir}`);
	execFileSync(
		process.execPath,
		[
			join(root, "node_modules/typescript/bin/tsc"),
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
		{ cwd: root, stdio: "inherit" },
	);
	const main = manifest.main.replace(/\.ts$/, ".js");
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({ ...manifest, main }),
	);
	for (const file of [
		// Claude copies these TypeScript sources into a separate hook runtime.
		"src/runtime/runners/confine-hook.ts",
		"src/runtime/runners/confine.ts",
		"packages/contract/src/permissions.ts",
		"packages/contract/package.json",
		"src/desktop/app-icon.svg",
		"src/desktop/preload.cjs",
		...globSync("src/server/migrations/{sqlite,postgres}/[0-9]*_*.sql", {
			cwd: root,
		}),
	]) {
		cpSync(join(root, file), join(dir, file));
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
		symlinkSync(join(root, path), join(dir, path), "dir");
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
