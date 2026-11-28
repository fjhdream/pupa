import assert from "node:assert/strict";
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
	// The composition root that runs the whole of Pupa on one computer.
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
