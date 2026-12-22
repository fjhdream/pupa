import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { relativeImportsOf } from "../src/runtime/import-closure.ts";
import {
	moduleOf,
	moduleRoots,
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
	"src/desktop": ["packages/contract/src", "src/runtime", "src/machine"],
} as const satisfies Record<string, readonly string[]>;

type Area = keyof typeof mayImport;

// Integration tests run the server, machine, and desktop together.
const testsMayAlsoImport: Partial<Record<Area, readonly Area[]>> = {
	"src/server": ["src/machine"],
	"src/machine": ["src/server"],
	"src/desktop": ["src/server"],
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
				...(from.endsWith(".test.ts") ||
				from === "src/machine/machine-test-helpers.ts"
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

const storeComposer = "src/server/store.ts";
const moduleStoreFile = /^src\/server\/modules\/[^/]+\/store\.ts$/;

const isAllowedModuleEntry = (from: string, to: string, module: string) => {
	const isIndex = to === `${module}/index.ts` || to === `${module}/index.tsx`;
	const isComposedStorePart =
		from === storeComposer &&
		(to === `${module}/store.ts` || to === `${module}/rows.ts`);
	const isJoinedRows = moduleStoreFile.test(from) && to === `${module}/rows.ts`;
	return isIndex || isComposedStorePart || isJoinedRows;
};

const entryBypasses = () => {
	const found: string[] = [];
	const roots = ["src", "web/src", "scripts", "e2e"];
	for (const file of roots.flatMap((root) =>
		sourceFilesUnder(join(repo, root)),
	)) {
		const from = toRepoPath(file);
		if (/\.test\.tsx?$/.test(from)) continue;
		for (const target of relativeImportsOf(file)) {
			const to = toRepoPath(target);
			const module = moduleOf(to);
			if (module === undefined || moduleOf(from) === module) continue;
			if (!isAllowedModuleEntry(from, to, module)) {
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

const maxLines = 800;
const maxModuleBytes = 160 * 1024;

const longFiles: Record<string, number> = {
	"src/server/modules/rooms/decisions.test.ts": 1654,
	"src/server/modules/rooms/decisions.ts": 852,
	"src/server/distributed-regressions.test.ts": 5440,
	"src/server/distributed.test.ts": 872,
	"src/server/modules/runs/durable-runs-formal-fixes.test.ts": 1333,
	"src/server/modules/runs/store.ts": 1179,
	"src/server/modules/runs/durable-runs.ts": 3983,
	"src/server/modules/runs/machines.test.ts": 1089,
	"src/server/membership.test.ts": 948,
	"src/server/modules/images/object-store.ts": 1028,
	"src/server/org-canary.test.ts": 1051,
	"src/server/modules/rooms/routes/deliveries.ts": 1061,
	"src/server/modules/workspaces/routes/workspaces.ts": 929,
	"src/server/modules/runs/run-scheduler.test.ts": 826,
	"src/server/modules/workspaces/server-workspace.ts": 994,
	"src/server/store.test.ts": 2244,
	"src/server/store.ts": 855,
	"src/server/modules/workspaces/workspaces.test.ts": 2395,
};

const largeModules: Record<string, number> = {
	"src/server/modules/runs": 213708,
};

const importDeclaration =
	/^(import|export)\s[^;]*?\bfrom\s*["'][^"']+["'];?[ \t]*\r?\n/gm;

const bodyOf = (file: string) =>
	readFileSync(file, "utf8").replace(importDeclaration, "");

const bodyLinesOf = (file: string) => bodyOf(file).split("\n").length - 1;

test("files stay short enough for an agent to read whole", () => {
	const found: string[] = [];
	for (const file of ["src/server", "web/src"].flatMap((root) =>
		sourceFilesUnder(join(repo, root)),
	)) {
		const path = toRepoPath(file);
		const lines = bodyLinesOf(file);
		const limit = longFiles[path] ?? maxLines;
		if (lines > limit) found.push(`${path}: ${lines} lines, limit ${limit}`);
	}
	for (const path of Object.keys(longFiles)) {
		const file = join(repo, path);
		if (!existsSync(file) || bodyLinesOf(file) <= maxLines) {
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
		bytes.set(
			module,
			(bytes.get(module) ?? 0) + Buffer.byteLength(bodyOf(file)),
		);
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

const tablesOf: Record<string, readonly string[]> = {
	"src/server/modules/accounts": ["users", "sessions"],
	"src/server/modules/orgs": [
		"orgs",
		"org_members",
		"org_invites",
		"org_capabilities",
	],
	"src/server/modules/rooms": [
		"deliveries",
		"delivery_editions",
		"events",
		"room_members",
		"room_snapshots",
		"room_leases",
		"invites",
		"client_message_ids",
		"owed_command_runs",
	],
	"src/server/modules/runs": ["durable_runs", "machines"],
	"src/server/modules/sandboxes": ["machine_sandboxes"],
	"src/server/modules/workspaces": [
		"workspaces",
		"workspace_syncs",
		"room_artifacts",
	],
	"src/server/modules/images": ["image_claims", "room_image_refs"],
};

const foreignTables: Record<string, readonly string[]> = {
	"src/server/modules/accounts": ["org_members"],
	"src/server/modules/images": ["durable_runs"],
	"src/server/modules/orgs": ["users"],
	"src/server/modules/rooms": [
		"durable_runs",
		"image_claims",
		"machines",
		"org_members",
		"room_image_refs",
		"users",
	],
	"src/server/modules/runs": ["workspace_syncs", "workspaces"],
	"src/server/modules/sandboxes": [
		"durable_runs",
		"machines",
		"workspace_syncs",
	],
	"src/server/modules/workspaces": ["durable_runs"],
};

const sqlIn = (source: string) =>
	[
		...source.matchAll(
			/"[^"\n]*\b(?:SELECT|INSERT|UPDATE|DELETE|WITH)\b[^"\n]*"|`[^`]*\b(?:SELECT|INSERT|UPDATE|DELETE|WITH)\b[^`]*`/g,
		),
	]
		.map((match) => match[0])
		.join("\n");

test("a module's SQL names only its own tables", () => {
	const owner = new Map(
		Object.entries(tablesOf).flatMap(([module, tables]) =>
			tables.map((table) => [table, module] as const),
		),
	);
	const found: string[] = [];
	for (const module of Object.keys(tablesOf)) {
		const file = join(repo, module, "store.ts");
		const sql = existsSync(file) ? sqlIn(readFileSync(file, "utf8")) : "";
		const named = new Set(
			[...owner.keys()].filter((table) =>
				new RegExp(`\\b${table}\\b`).test(sql),
			),
		);
		const allowed = foreignTables[module] ?? [];
		for (const table of named) {
			if (owner.get(table) !== module && !allowed.includes(table)) {
				found.push(`${module} names ${table}, which ${owner.get(table)} owns`);
			}
		}
		for (const table of allowed) {
			if (!named.has(table)) found.push(`${module} no longer names ${table}`);
		}
	}
	assert.deepEqual(
		found.sort(),
		[],
		"Ask the owning module for the data instead of reading its table. Delete a foreignTables entry the module no longer needs.",
	);
});
