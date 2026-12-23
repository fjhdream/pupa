import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";

// Applied while Node loads the module, so the file on disk stays as it is.
export interface Splice {
	file: string;
	start: number;
	end: number;
	replacement: string;
}

// node --test, as in pnpm test, and not node <file>: test-postgres.ts loads an
// exit hook that ends the process with code 0 even when a test has failed.
export function testArguments(file: string, skip: string, names: string[]) {
	return [
		"--test",
		"--test-reporter=tap",
		`--test-skip-pattern=${skip}`,
		...names.map((name) => {
			const literal = name.replace(/[\\^$.*+?()[\]{}|]/g, String.raw`\$&`);
			return `--test-name-pattern=^${literal}$`;
		}),
		file,
	];
}

const spliceFile = process.env.PUPA_MUTATION_SPLICE;
if (spliceFile !== undefined) {
	const splice: Splice = JSON.parse(readFileSync(spliceFile, "utf8"));
	registerHooks({
		load: (url, context, nextLoad) => {
			const loaded = nextLoad(url, context);
			if (!url.endsWith(`/${splice.file}`)) return loaded;
			const source = String(loaded.source ?? "");
			return {
				...loaded,
				source:
					source.slice(0, splice.start) +
					splice.replacement +
					source.slice(splice.end),
			};
		},
	});
}

const testFile = process.argv[1];

// A mutant only needs a failure, not the smallest one, and shrinking can take
// longer than the rest of the run.
if (testFile?.endsWith(".pbt.test.ts")) {
	const { default: fc } = await import("fast-check");
	fc.configureGlobal({ ...fc.readConfigureGlobal(), endOnFailure: true });
}

export interface V8Script {
	url: string;
	functions: Array<{ ranges: V8Range[] }>;
}
interface V8Range {
	startOffset: number;
	endOffset: number;
	count: number;
}
export interface Profile {
	pid: number;
	// Empty for what ran before the first test.
	name: string;
	seconds: number;
	scripts: V8Script[];
}

const profileDir = process.env.PUPA_MUTATION_PROFILE;
// Coverage does not count a call that V8 has inlined, so a test that runs after
// a busy one would seem to miss the code.
if (profileDir) {
	setFlagsFromString("--no-opt");
	setFlagsFromString("--no-maglev");
}
const underRunner = process.env.NODE_TEST_CONTEXT !== undefined;
if (profileDir && underRunner && testFile?.endsWith(".test.ts")) {
	const { Session } = await import("node:inspector");
	const { beforeEach } = await import("node:test");
	const wanted = (process.env.PUPA_MUTATION_TARGETS ?? "").split(",");
	const session = new Session();
	session.connect();
	session.post("Profiler.enable");
	session.post("Profiler.startPreciseCoverage", {
		callCount: true,
		detailed: true,
	});
	mkdirSync(profileDir, { recursive: true });
	let count = 0;
	let since = performance.now();
	function save(name: string) {
		const seconds = (performance.now() - since) / 1000;
		session.post("Profiler.takePreciseCoverage", (error, taken) => {
			if (error) throw error;
			const scripts = taken.result.filter(({ url }) =>
				wanted.some((file) => url.endsWith(`/${file}`)),
			);
			const profile: Profile = { pid: process.pid, name, seconds, scripts };
			count += 1;
			writeFileSync(
				join(profileDir ?? "", `${process.pid}-${count}.json`),
				JSON.stringify(profile),
			);
		});
		since = performance.now();
	}
	let current = "";
	// Hooks at the top level also run for subtests, which belong to their parent.
	beforeEach((context) => {
		if (context.fullName !== context.name) return;
		save(current);
		current = context.name;
	});
	process.once("exit", () => {
		save(current);
	});
}
