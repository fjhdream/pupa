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
	"src/web": ["src/contract"],
	"src/server": ["src/contract"],
	"src/machine": ["src/contract"],
	"src/desktop": ["src/contract", "src/server", "src/machine"],
} as const satisfies Record<string, readonly string[]>;

type Area = keyof typeof mayImport;

// Imports that cross a boundary today. The machine program borrows the agent
// runners from the server, and the server embeds the machine for the desktop
// app. This list may only shrink: remove an entry when its import goes away.
const knownCrossings = [
	"src/machine/machine.test.ts -> src/server/log.ts",
	"src/machine/machine.test.ts -> src/server/runner-failure.ts",
	"src/machine/machine.test.ts -> src/server/runners/scripted.ts",
	"src/machine/machine.test.ts -> src/server/runs.ts",
	"src/machine/machine.test.ts -> src/server/testing.ts",
	"src/machine/main.ts -> src/server/log.ts",
	"src/machine/main.ts -> src/server/runners/claude-code.ts",
	"src/machine/main.ts -> src/server/runners/codex.ts",
	"src/machine/main.ts -> src/server/runners/confine.ts",
	"src/machine/main.ts -> src/server/runners/cursor.ts",
	"src/machine/probe.test.ts -> src/server/runners/confine.ts",
	"src/machine/probe.ts -> src/server/runners/claude-version.ts",
	"src/machine/probe.ts -> src/server/runners/command.ts",
	"src/machine/probe.ts -> src/server/runners/confine.ts",
	"src/machine/run-machine.ts -> src/server/guard.ts",
	"src/machine/run-machine.ts -> src/server/log.ts",
	"src/machine/run-machine.ts -> src/server/runner-failure.ts",
	"src/machine/run-machine.ts -> src/server/runs.ts",
	"src/server/local-computer.ts -> src/machine/run-machine.ts",
];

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
			const allowed: readonly string[] = mayImport[fromArea];
			if (toArea !== fromArea && !allowed.includes(toArea)) {
				found.push(`${from} -> ${to}`);
			}
		}
	}
	return found.sort();
};

test("src folders import only the folders their rule allows", () => {
	const found = crossings();
	const added = found.filter((edge) => !knownCrossings.includes(edge));
	const gone = knownCrossings.filter((edge) => !found.includes(edge));
	assert.deepEqual(
		added,
		[],
		"These imports cross a boundary. Import through src/contract, or move the code so the rule allows it.",
	);
	assert.deepEqual(
		gone,
		[],
		"These known crossings no longer exist. Delete them from knownCrossings.",
	);
});
