import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	relativeImportsOf,
	repo,
	sourceFilesUnder,
	toRepoPath,
} from "./import-graph.ts";

const mayImport = {
	"packages/contract/src": [],
	"src/runtime": ["packages/contract/src"],
	// The page reaches the contract as the @pupa/contract package, so no
	// relative import may leave web/src.
	"web/src": [],
	"src/server": ["packages/contract/src", "src/runtime"],
	"src/machine": ["packages/contract/src", "src/runtime"],
	"src/local": [
		"packages/contract/src",
		"src/runtime",
		"src/server",
		"src/machine",
	],
	"src/desktop": [
		"packages/contract/src",
		"src/runtime",
		"src/server",
		"src/machine",
		"src/local",
	],
} as const satisfies Record<string, readonly string[]>;

type Area = keyof typeof mayImport;

// Integration tests run the server and the machine program together.
const testsMayAlsoImport: Partial<Record<Area, readonly Area[]>> = {
	"src/server": ["src/machine"],
	"src/machine": ["src/server"],
};

const isArea = (name: string): name is Area => Object.hasOwn(mayImport, name);

const areaOf = (path: string): Area => {
	const area = Object.keys(mayImport).find((folder) =>
		path.startsWith(`${folder}/`),
	);
	if (area === undefined || !isArea(area)) {
		throw new Error(`${path} is in no folder with an import rule.`);
	}
	return area;
};

const crossings = () => {
	const found: string[] = [];
	const roots = ["src", "packages/contract/src", "web/src"];
	for (const file of roots.flatMap((root) =>
		sourceFilesUnder(join(repo, root)),
	)) {
		const from = toRepoPath(file);
		const fromArea = areaOf(from);
		for (const target of relativeImportsOf(file)) {
			const to = toRepoPath(target);
			const toArea = areaOf(to);
			const allowed: readonly string[] = [
				...mayImport[fromArea],
				...(from.endsWith(".test.ts")
					? (testsMayAlsoImport[fromArea] ?? [])
					: []),
			];
			if (toArea !== fromArea && !allowed.includes(toArea)) {
				found.push(`${from} -> ${to}`);
			}
		}
	}
	return found.sort();
};

test("src folders import only the folders their rule allows", () => {
	assert.deepEqual(
		crossings(),
		[],
		"These imports cross a boundary. Import through packages/contract or src/runtime, or move the code so the rule allows it.",
	);
});

// A module is one folder under a module root. Code outside the module
// reaches it only through the module's index file.
const moduleRoots = ["src/server/modules", "web/src/features"];

const moduleOf = (path: string) => {
	for (const root of moduleRoots) {
		if (!path.startsWith(`${root}/`)) continue;
		const [name, ...rest] = path.slice(root.length + 1).split("/");
		if (rest.length > 0) return `${root}/${name}`;
	}
	return undefined;
};

const entryBypasses = () => {
	const found: string[] = [];
	const roots = ["src", "web/src", "scripts", "e2e"];
	for (const file of roots.flatMap((root) =>
		sourceFilesUnder(join(repo, root)),
	)) {
		const from = toRepoPath(file);
		// Tests may reach inside a module to pin its internals.
		if (/\.test\.tsx?$/.test(from)) continue;
		for (const target of relativeImportsOf(file)) {
			const to = toRepoPath(target);
			const module = moduleOf(to);
			if (module === undefined || moduleOf(from) === module) continue;
			if (to !== `${module}/index.ts` && to !== `${module}/index.tsx`) {
				found.push(`${from} -> ${to}`);
			}
		}
	}
	return found.sort();
};

test("code outside a module imports it only through its index file", () => {
	assert.deepEqual(
		entryBypasses(),
		[],
		"These imports reach inside another module. Export what you need from that module's index file and import that.",
	);
});

// An agent should be able to read a whole file, and hold a whole module
// with room left to work. 800 lines is one page of an agent's file reader.
// 160 KB is about 45k tokens, under a quarter of a 200k-token window.
const maxLines = 800;
const maxModuleBytes = 160 * 1024;

// Files that were already too long when the limit came in. Each may shrink
// but not grow. Delete the entry once the file is under the limit.
const longFiles: Record<string, number> = {
	"src/server/decisions.test.ts": 1421,
	"src/server/decisions.ts": 815,
	"src/server/distributed-regressions.test.ts": 5473,
	"src/server/distributed.test.ts": 923,
	"src/server/durable-runs-formal-fixes.test.ts": 1373,
	"src/server/durable-runs.ts": 3447,
	"src/server/machines.test.ts": 1100,
	"src/server/machines.ts": 832,
	"src/server/membership.test.ts": 1063,
	"src/server/object-store.ts": 1039,
	"src/server/org-canary.test.ts": 978,
	"src/server/routes/deliveries.ts": 1153,
	"src/server/run-scheduler.test.ts": 853,
	"src/server/store.test.ts": 1357,
	"src/server/store.ts": 3389,
	"web/src/AddAgentPermissions.tsx": 1152,
};

// Modules that were already too large when they moved in, same rule.
const largeModules: Record<string, number> = {};

const linesOf = (file: string) =>
	readFileSync(file, "utf8").split("\n").length - 1;

test("files stay short enough for an agent to read whole", () => {
	const found: string[] = [];
	for (const file of ["src/server", "web/src"].flatMap((root) =>
		sourceFilesUnder(join(repo, root)),
	)) {
		const path = toRepoPath(file);
		const lines = linesOf(file);
		const limit = longFiles[path] ?? maxLines;
		if (lines > limit) found.push(`${path}: ${lines} lines, limit ${limit}`);
	}
	for (const path of Object.keys(longFiles)) {
		const file = join(repo, path);
		if (!existsSync(file) || linesOf(file) <= maxLines) {
			found.push(`${path}: no longer over ${maxLines} lines`);
		}
	}
	assert.deepEqual(
		found.sort(),
		[],
		`Split a file that outgrew its limit. Delete or move the longFiles entry of a file that is gone, moved, or under ${maxLines} lines.`,
	);
});

test("modules stay small enough for an agent to hold whole", () => {
	const bytes = new Map<string, number>();
	for (const file of moduleRoots.flatMap((root) =>
		existsSync(join(repo, root)) ? sourceFilesUnder(join(repo, root)) : [],
	)) {
		const path = toRepoPath(file);
		const module = moduleOf(path);
		if (module === undefined || /\.test\.tsx?$/.test(path)) continue;
		bytes.set(module, (bytes.get(module) ?? 0) + readFileSync(file).length);
	}
	const found: string[] = [];
	for (const [module, size] of bytes) {
		const limit = largeModules[module] ?? maxModuleBytes;
		if (size > limit) found.push(`${module}: ${size} bytes, limit ${limit}`);
	}
	for (const module of Object.keys(largeModules)) {
		if ((bytes.get(module) ?? 0) <= maxModuleBytes) {
			found.push(`${module}: no longer over ${maxModuleBytes} bytes`);
		}
	}
	assert.deepEqual(
		found.sort(),
		[],
		`Split a module that outgrew its limit. Delete the largeModules entry of a module that is gone or under ${maxModuleBytes} bytes.`,
	);
});
