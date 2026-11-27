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
	"src/contract": [],
	"src/runtime": ["src/contract"],
	"src/web": ["src/contract"],
	"src/server": ["src/contract", "src/runtime"],
	"src/machine": ["src/contract", "src/runtime"],
	"src/desktop": ["src/contract", "src/runtime", "src/server", "src/machine"],
} as const satisfies Record<string, readonly string[]>;

type Area = keyof typeof mayImport;

// Integration tests run the server and the machine program together.
const testsMayAlsoImport: Partial<Record<Area, readonly Area[]>> = {
	"src/server": ["src/machine"],
	"src/machine": ["src/server"],
};

const isArea = (name: string): name is Area => Object.hasOwn(mayImport, name);

const areaOf = (path: string): Area => {
	const [top, folder] = path.split("/");
	const area = `${top}/${folder}`;
	if (!isArea(area)) {
		throw new Error(`${path} is in ${area}, which has no import rule.`);
	}
	return area;
};

const crossings = () => {
	const found: string[] = [];
	for (const file of sourceFilesUnder(join(repo, "src"))) {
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
		"These imports cross a boundary. Import through src/contract or src/runtime, or move the code so the rule allows it.",
	);
});
