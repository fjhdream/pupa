import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	globSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { withCleanDisk } from "./mutation-databases.ts";
import {
	type Profile,
	type Splice,
	testArguments,
	type V8Script,
} from "./mutation-hook.ts";
import type { Plan, TestCase, TestRun } from "./mutation-tests.ts";

// Stryker rewrites the source in place, because web tests reach @pupa/contract
// through a symlink that a sandbox copy would not follow.
const usage = `Mutation testing with StrykerJS. Run it in a clean checkout that nobody edits.

  W="node scripts/with-test-postgres.ts -- scripts/mutation.ts"
  $W cover                  record which test runs which code
  $W run <file>             Stryker's mutants
  $W run <file> --sql       this script's mutants of the SQL
  $W run <file> --again     only what the baseline missed, under the label "after"
  $W audit <file>           recheck Stryker's verdicts without Stryker
  $W try <file> [--sql] --ids 3,14 --only <test file>
                            does this test catch these mutants?
  node scripts/mutation.ts report <file> [--sql] [--unseal]

run and report also take --label <name>. run takes --resume, --sample <count>,
--max-seconds <per test> and --jobs <count>. audit and try leave the source
on disk alone, so they are safe while you edit.`;

const out = ".verify/mutation";
const coverageFile = join(out, "coverage.json");

// Tests that time the code or scan its source text say nothing about a mutant:
// instrumented code is slower and longer.
const skip = "stays fast|ReDoS guard";
const sourceScanners = new Set([
	"scripts/boundaries.test.ts",
	"scripts/google-style-check.test.ts",
	"web/src/design-rules.test.ts",
	"web/src/print-copy.test.ts",
]);
const testGlobs = [
	"src/**/*.test.ts",
	"packages/*/src/**/*.test.ts",
	"web/src/**/*.test.ts",
	"scripts/**/*.test.ts",
];
const targets = [
	"packages/contract/src/room-commands.ts",
	"packages/contract/src/room-editions.ts",
	"packages/contract/src/room-queries.ts",
	"packages/contract/src/room-reducer.ts",
	"packages/contract/src/room-runs.ts",
	"packages/contract/src/mentions.ts",
	"packages/contract/src/workspaces.ts",
	"packages/contract/src/diagnostics/redact.ts",
	"packages/contract/src/diagnostics/redact-json.ts",
	"src/server/modules/runs/boot-adoption.ts",
	"src/server/modules/runs/durable-runs.ts",
	"src/server/modules/runs/holds.ts",
	"src/server/modules/runs/machine-dispatch.ts",
	"src/server/modules/runs/machine-heartbeat.ts",
	"src/server/modules/runs/machine-jobs.ts",
	"src/server/modules/runs/machine-presence.ts",
	"src/server/modules/runs/machine-pull.ts",
	"src/server/modules/runs/machine-reports.ts",
	"src/server/modules/runs/machine-syncs.ts",
	"src/server/modules/runs/outbox-drain.ts",
	"src/server/modules/runs/run-input.ts",
	"src/server/modules/runs/run-steps.ts",
	"src/server/modules/runs/run-sweep.ts",
	"src/server/modules/runs/run-transitions.ts",
	"src/server/modules/runs/store.ts",
];

interface Range {
	startOffset: number;
	endOffset: number;
	count: number;
}
// One V8 function: its own range first, then its blocks.
type FunctionRanges = Range[];
type Functions = FunctionRanges[];
type Files = Record<string, Functions[]>;
interface Covered {
	file: string;
	cases: Array<TestCase & { files: Files }>;
}
interface Mutant {
	id: string;
	kind: string;
	start: number;
	end: number;
	replacement: string;
}
type Verdict =
	| "killed"
	| "timeout"
	| "survived"
	| "uncovered"
	| "vanished"
	| "refused"
	| "does not compile"
	| "unsampled";

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		jobs: { type: "string", default: "3" },
		"max-seconds": { type: "string", default: "30" },
		only: { type: "string" },
		sample: { type: "string" },
		sql: { type: "boolean", default: false },
		again: { type: "boolean", default: false },
		resume: { type: "boolean", default: false },
		unseal: { type: "boolean", default: false },
		label: { type: "string" },
		ids: { type: "string", default: "" },
	},
});
const [command, target = ""] = positionals;
const jobs = Number(values.jobs);
const label = values.label ?? (values.again ? "after" : "baseline");
if (values.again && label === "baseline") {
	throw new Error("--again reads the baseline, so it needs another --label.");
}
// The label names a folder that a run deletes first.
if (!/^[\w-]+$/.test(label)) {
	throw new Error("--label takes letters, digits, _ and -.");
}
const source = targets.includes(target) ? readFileSync(target, "utf8") : "";
function dirOf(label: string) {
	return join(out, label, basename(target, ".ts") + (values.sql ? "-sql" : ""));
}
const dir = dirOf(label);

function readJson<T>(file: string): T {
	return JSON.parse(readFileSync(file, "utf8"));
}
function hash(text: string) {
	return createHash("sha256").update(`pupa ${text}`).digest("hex");
}

function node(args: string[], env: NodeJS.ProcessEnv, quiet: boolean) {
	return new Promise<number>((done, reject) => {
		const child = spawn(process.execPath, args, {
			stdio: quiet ? "ignore" : ["ignore", "inherit", "inherit"],
			env: { ...process.env, ...env },
		});
		child.once("error", reject);
		child.once("exit", (code) => done(code ?? 1));
	});
}

async function inParallel<T>(items: T[], work: (item: T) => Promise<void>) {
	const queue = items.values();
	await Promise.all(
		Array.from({ length: jobs }, async () => {
			for (const item of queue) {
				await work(item);
			}
		}),
	);
}

function addCoverage(files: Files, scripts: V8Script[]) {
	for (const { url, functions } of scripts) {
		const file = targets.find((path) => url.endsWith(`/${path}`));
		if (file === undefined) continue;
		files[file] ??= [];
		files[file].push(functions.map(({ ranges }) => ranges));
	}
}

// Node starts in about a second, so splitting a quick file saves nothing.
async function casesOf(file: string): Promise<Covered["cases"]> {
	const into = mkdtempSync(join(tmpdir(), "pupa-mutation-"));
	const started = performance.now();
	const code = await node(
		testArguments(file, skip, []),
		{
			NODE_V8_COVERAGE: join(into, "processes"),
			NODE_OPTIONS: `--import=${resolve("scripts/mutation-hook.ts")}`,
			PUPA_MUTATION_PROFILE: join(into, "tests"),
			PUPA_MUTATION_TARGETS: targets.join(","),
		},
		true,
	);
	const seconds = (performance.now() - started) / 1000;
	if (code !== 0) throw new Error(`${file} fails before any mutation.`);
	const profiles = readdirSync(join(into, "tests")).map((name) =>
		readJson<Profile>(join(into, "tests", name)),
	);
	const others: Files = {};
	for (const name of readdirSync(join(into, "processes"))) {
		if (profiles.some(({ pid }) => name.startsWith(`coverage-${pid}-`))) {
			continue;
		}
		addCoverage(
			others,
			readJson<{ result: V8Script[] }>(join(into, "processes", name)).result,
		);
	}
	rmSync(into, { recursive: true, force: true });
	// Tests of a suite can overlap, so their coverage cannot be told apart.
	const suites = /\b(?:describe|suite)\(/.test(readFileSync(file, "utf8"));
	const names = new Set(profiles.map(({ name }) => name));
	names.delete("");
	const tests = suites ? 1 : names.size;
	const whole = { file, seconds, tests, files: others };
	if (seconds <= 3 || suites) {
		for (const { scripts } of profiles) {
			addCoverage(whole.files, scripts);
		}
		return [whole];
	}
	const cases: Covered["cases"] = Object.keys(others).length > 0 ? [whole] : [];
	for (const [name, parts] of Map.groupBy(profiles, (part) => part.name)) {
		const files: Files = {};
		for (const { scripts } of parts) {
			addCoverage(files, scripts);
		}
		if (Object.keys(files).length === 0) continue;
		const took = parts.reduce((sum, part) => sum + part.seconds, 0);
		const alone =
			name === "" || !callsInto(files) || (await passesAlone(file, name));
		cases.push(
			alone
				? { file, name, seconds: took, files }
				: { file, seconds, tests, files },
		);
	}
	return cases;
}

function callsInto(files: Files) {
	return Object.values(files).some((processes) => processes.some(called));
}

// Every importer runs a module's top level, the function that starts at 0.
function called(functions: Functions) {
	return functions.some(
		([own]) => own !== undefined && own.startOffset > 0 && own.count > 0,
	);
}

async function passesAlone(file: string, name: string) {
	const args = testArguments(file, skip, [name]);
	return (await node(args, {}, true)) === 0;
}

async function cover() {
	const tests = globSync(values.only ?? testGlobs)
		.filter((file) => !sourceScanners.has(file))
		.sort();
	const covered: Covered[] = [];
	await inParallel(tests, async (file) => {
		covered.push({ file, cases: await casesOf(file) });
	});
	const old = values.only ? readJson<Covered[]>(coverageFile) : [];
	mkdirSync(out, { recursive: true });
	writeFileSync(
		coverageFile,
		JSON.stringify([
			...old.filter(({ file }) => !tests.includes(file)),
			...covered,
		]),
	);
	const cases = covered.reduce((sum, { cases: { length } }) => sum + length, 0);
	console.log(`covered ${tests.length} test files as ${cases} cases`);
}

function ran(functions: Functions, offset: number): boolean {
	let inner: Range | undefined;
	for (const range of functions.flat()) {
		if (range.startOffset > offset || range.endOffset <= offset) continue;
		const size = range.endOffset - range.startOffset;
		if (!inner || size <= inner.endOffset - inner.startOffset) inner = range;
	}
	return (inner?.count ?? 0) > 0;
}

const lineStarts = [0];
for (
	let at = source.indexOf("\n");
	at >= 0;
	at = source.indexOf("\n", at + 1)
) {
	lineStarts.push(at + 1);
}
function lineOf(offset: number) {
	return lineStarts.findLastIndex((start) => start <= offset) + 1;
}

const stryker = createRequire(
	createRequire(import.meta.url).resolve("@stryker-mutator/core"),
);

interface Position {
	line: number;
	column: number;
}

function loadStrykers(name: string) {
	return import(pathToFileURL(stryker.resolve(name)).href);
}

function offsetOf({ line, column }: Position) {
	return (lineStarts[line] ?? 0) + column;
}

async function strykerMutants(): Promise<Mutant[]> {
	const { createInstrumenter } = await loadStrykers(
		"@stryker-mutator/instrumenter",
	);
	const { createInjector } = await loadStrykers("typed-inject");
	const silent = new Proxy({}, { get: () => () => false });
	const instrumenter = createInjector()
		.provideValue("logger", silent)
		.injectFunction(createInstrumenter);
	const { mutants } = await instrumenter.instrument(
		[{ name: target, content: source, mutate: true }],
		{ ignorers: [], excludedMutations: [], plugins: null },
	);
	return mutants.map(
		(mutant: {
			id: string;
			mutatorName: string;
			replacement: string;
			location: { start: Position; end: Position };
		}) => ({
			id: mutant.id,
			kind: mutant.mutatorName,
			start: offsetOf(mutant.location.start),
			end: offsetOf(mutant.location.end),
			// The text goes between neighbours, as in a && b && c.
			replacement:
				mutant.mutatorName === "LogicalOperator"
					? `(${mutant.replacement})`
					: mutant.replacement,
		}),
	);
}

// Stryker empties a whole SQL string, which any test notices. These drop one
// condition, move one boundary or skip one assignment. The dropped text stays in
// the statement, so every $n keeps a use and Postgres accepts it.
async function sqlMutants(): Promise<Mutant[]> {
	const operand = String.raw`(?:\$\d+(?:::boolean)?|\$\$\{[^}]+\}|'[^']*'|[a-z_]+\.[a-z_]+|0\b)`;
	const name = String.raw`(?:[a-z_]+\.)?[a-z_]+`;
	const atom = String.raw`(?:${name} IS (?:NOT )?NULL|${name} (?:=|!=|<=|>=|<|>) ${operand}|${name} = ANY\([^)]*\)|${name} IN \([^)]*\)|(?:NOT )?(?:\$\d+::boolean|cancel_requested|reran_pending|sandbox|hurry)\b)`;
	const found: Array<Omit<Mutant, "id">> = [];
	function add(kind: string, start: number, text: string, next: string) {
		found.push({ kind, start, end: start + text.length, replacement: next });
	}
	const condition = new RegExp(
		String.raw`(?<before>\b(?:AND|OR|WHERE)\s+|\(|["\`])(?<atom>${atom})(?!\s*(?:\|\||&&))(?<after>\s+OR\b)?`,
		"g",
	);
	for (const match of source.matchAll(condition)) {
		const { before = "", atom: text = "", after } = match.groups ?? {};
		const start = match.index + before.length;
		const either = before.startsWith("OR") || after !== undefined;
		add(
			"dropped condition",
			start,
			text,
			either ? `(${text} AND FALSE)` : `(${text} OR TRUE)`,
		);
		const bound = /(<=|>=|<|>)/.exec(text);
		if (bound === null) continue;
		const [sign = ""] = bound;
		const moved = sign.length === 2 ? sign.slice(0, 1) : `${sign}=`;
		add("moved boundary", start + bound.index, sign, moved);
	}
	for (const match of source.matchAll(/(?:NOT )?EXISTS \(/g)) {
		let end = match.index + match[0].length;
		for (let depth = 1; depth > 0; end += 1) {
			if (source[end] === "(") depth += 1;
			if (source[end] === ")") depth -= 1;
		}
		const text = source.slice(match.index, end);
		add("dropped condition", match.index, text, `(${text} OR TRUE)`);
	}
	const assignment =
		/(?<before>\bSET\s+|,\s+)(?<column>[a-z_]+) = (?<value>(?:CASE[\s\S]*?END|COALESCE\([^)]*\)|[^,\n]+?))(?=,|\s+WHERE|\n)/g;
	for (const update of source.matchAll(/\bSET\s[\s\S]*?\bWHERE\b/g)) {
		for (const match of update[0].matchAll(assignment)) {
			const { before = "", column = "", value = "" } = match.groups ?? {};
			if (column === "updated_at" || value === "") continue;
			const start =
				update.index + match.index + before.length + column.length + 3;
			add(
				"skipped assignment",
				start,
				value,
				`CASE WHEN TRUE THEN ${column} ELSE ${value} END`,
			);
		}
	}
	for (const match of source.matchAll(/\bFOR UPDATE\b/g)) {
		add("dropped lock", match.index, match[0], "");
	}
	for (const match of source.matchAll(/ORDER BY \w+ (ASC)/g)) {
		add("reversed order", match.index + match[0].length - 3, "ASC", "DESC");
	}
	const strings = (await strykerMutants()).filter(
		({ kind }) => kind === "StringLiteral",
	);
	const statements = found.flatMap(({ start }) =>
		strings
			.filter((text) => text.start < start && start < text.end)
			.sort((a, b) => b.start - a.start)
			.slice(0, 1),
	);
	return [
		...[...new Set(statements)].map((statement) => ({
			...statement,
			id: `control-${statement.id}`,
			kind: control,
		})),
		...found
			.sort((a, b) => a.start - b.start)
			.map((mutant, index) => ({ id: String(index), ...mutant })),
	];
}
const control = "emptied statement";

function mutantsOfTarget() {
	return values.sql ? sqlMutants() : strykerMutants();
}

// Half of the units are sealed: whoever writes tests does not see what survived
// there, so a kill rate that rises in the sealed half too shows that the new
// tests check behavior, not the mutants on the list.
const unitStart =
	/^(?:(?:export )?(?:const|function|type) (\w+)|\t(?:const |async )?(\w+)(?: = |: |\()|\t\tcase "([\w.]+)":)/;
function unitOf(offset: number): string {
	for (let line = lineOf(offset); line > 0; line -= 1) {
		const from = lineStarts[line - 1] ?? 0;
		const match = unitStart.exec(source.slice(from, lineStarts[line]));
		if (match) return `${match[1] ?? match[2] ?? match[3]}:${line}`;
	}
	return "top";
}
function sealedUnits(mutants: Mutant[]): Set<string> {
	const sizes = Map.groupBy(mutants, ({ start }) => unitOf(start));
	const sealed = new Set<string>();
	let count = 0;
	for (const unit of [...sizes.keys()].sort((a, b) =>
		hash(target + a) < hash(target + b) ? -1 : 1,
	)) {
		const size = sizes.get(unit)?.length ?? 0;
		if (count + size > mutants.length / 2) continue;
		sealed.add(unit);
		count += size;
	}
	return sealed;
}

const missed = new Set<Verdict>(["survived", "vanished", "uncovered"]);

const uncompilableIn = new Map<string, Set<string>>();
function uncompilable(label: string): Set<string> {
	const file = join(dirOf(label), "uncompilable.json");
	const known =
		uncompilableIn.get(label) ??
		new Set(existsSync(file) ? readJson<string[]>(file) : []);
	uncompilableIn.set(label, known);
	return known;
}

function recordOf(label: string, id: string) {
	return join(dirOf(label), "runs", `${id}.json`);
}
// A later run only repeats what the baseline missed.
function verdictOf(label: string, id: string): Verdict {
	if (uncompilable(label).has(id)) return "does not compile";
	const file = recordOf(label, id);
	const runs = existsSync(file) ? readJson<TestRun[] | null>(file) : null;
	if (runs !== null) return verdictFrom(runs);
	return label === "baseline" ? "unsampled" : verdictOf("baseline", id);
}
function verdictFrom(runs: TestRun[]): Verdict {
	if (runs.length === 0) return "uncovered";
	if (runs.some(({ refused }) => refused !== undefined)) return "refused";
	const last = runs.at(-1)?.result;
	if (last === "timeout" || last === "vanished") return last;
	return last === "fail" ? "killed" : "survived";
}

function planFor(mutants: Mutant[]): Plan {
	const limit = Number(values["max-seconds"]);
	const cases: TestCase[] = [];
	const reaches: Array<(offset: number) => boolean> = [];
	for (const covered of readJson<Covered[]>(coverageFile)) {
		const inFile = covered.cases.flatMap(({ files, ...test }) => {
			const processes = files[target];
			if (processes === undefined) return [];
			return [{ ...test, processes, calls: processes.some(called) }];
		});
		const setup = inFile.find(({ name }) => name === "")?.processes ?? [];
		for (const { processes, calls, ...test } of inFile) {
			// Only tests that also call into the file, or cost next to nothing, are
			// worth a run for a mutant in its top level.
			if (test.name === "" || (!calls && test.seconds > 1)) continue;
			if (test.seconds > limit) {
				console.log(`left out, ${test.seconds.toFixed(0)} s: ${test.file}`);
				continue;
			}
			cases.push(test);
			const ranges = [...processes, ...setup];
			reaches.push((offset) =>
				ranges.some((functions) => ran(functions, offset)),
			);
		}
	}
	const sample = Number(values.sample ?? mutants.length);
	const drawn = new Set(
		mutants
			.map(({ id }) => id)
			.sort((a, b) => (hash(target + a) < hash(target + b) ? -1 : 1))
			.slice(0, sample),
	);
	function wanted({ id }: Mutant) {
		if (values.resume && existsSync(recordOf(label, id))) return false;
		if (!values.again) return drawn.has(id);
		return missed.has(verdictOf("baseline", id));
	}
	return {
		cases,
		byMutant: Object.fromEntries(
			mutants.map((mutant) => [
				mutant.id,
				wanted(mutant)
					? reaches.flatMap((reach, index) =>
							reach(mutant.start) ? [index] : [],
						)
					: null,
			]),
		),
		skip,
	};
}

async function runSpliced(mutant: Mutant, planFile: string, into: string) {
	const spliceFile = resolve(into, "splices", `${mutant.id}.json`);
	mkdirSync(join(into, "splices"), { recursive: true });
	const splice: Splice = { file: target, ...mutant };
	writeFileSync(spliceFile, JSON.stringify(splice));
	await node(
		["scripts/mutation-tests.ts"],
		{
			PUPA_MUTATION_PLAN: planFile,
			PUPA_MUTATION_SPLICE: spliceFile,
			__STRYKER_ACTIVE_MUTANT__: mutant.id,
		},
		true,
	);
	const runs = readJson<TestRun[]>(join(into, "runs", `${mutant.id}.json`));
	const refused = runs.at(-1)?.refused;
	return { verdict: verdictFrom(runs), refused };
}

async function run() {
	const mutants = await mutantsOfTarget();
	const plan = planFor(mutants);
	if (!values.resume) rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	const planFile = resolve(dir, "plan.json");
	writeFileSync(planFile, JSON.stringify(plan));
	const planned = Object.values(plan.byMutant).filter(
		(tests) => tests !== null,
	);
	console.log(
		`${mutants.length} mutants, ${planned.length} to run, ${plan.cases.length} test cases`,
	);
	if (values.sql) {
		const { controls = [], changes = [] } = Object.groupBy(
			mutants.filter(({ id }) => plan.byMutant[id] !== null),
			({ kind }) => (kind === control ? "controls" : "changes"),
		);
		await inParallel(controls, async (mutant) => {
			await runSpliced(mutant, planFile, dir);
		});
		if (
			controls.length > 0 &&
			!controls.some(({ id }) => verdictOf(label, id) === "killed")
		) {
			throw new Error("No test fails without its SQL statement.");
		}
		await inParallel(changes, async (mutant) => {
			await runSpliced(mutant, planFile, dir);
		});
		return;
	}
	const config = join(dir, "stryker.config.json");
	writeFileSync(
		config,
		JSON.stringify({
			testRunner: "command",
			commandRunner: { command: "node scripts/mutation-tests.ts" },
			mutate: [target],
			inPlace: true,
			coverageAnalysis: "off",
			concurrency: jobs,
			// scripts/mutation-tests.ts has a limit per test file; this one only
			// catches a hang in that script.
			timeoutMS: 1_800_000,
			dryRunTimeoutMinutes: 30,
			reporters: ["json"],
			jsonReporter: { fileName: join(dir, "mutation.json") },
			tempDirName: join(out, "tmp"),
			disableTypeChecks: false,
		}),
	);
	const bin = resolve(
		stryker.resolve("@stryker-mutator/core/package.json"),
		"../bin/stryker.js",
	);
	process.exitCode = await node(
		[bin, "run", config],
		{ PUPA_MUTATION_PLAN: planFile },
		false,
	);
	if (process.exitCode === 0) await typecheck();
}

// Stryker's typescript-checker needs the compiler API, which TypeScript 7 does
// not export.
async function typecheck() {
	const mutants = await mutantsOfTarget();
	const rejected = [...uncompilable(label)];
	const tsc = ["node_modules/typescript/lib/tsc.js", "-p", "tsconfig.json"];
	async function compiles() {
		return (await node(tsc, {}, true)) === 0;
	}
	if (!(await compiles())) {
		throw new Error("The code does not compile before any mutation.");
	}
	try {
		for (const { id, start, end, replacement } of mutants) {
			if (!missed.has(verdictOf(label, id))) continue;
			writeFileSync(
				target,
				source.slice(0, start) + replacement + source.slice(end),
			);
			if (!(await compiles())) rejected.push(id);
		}
	} finally {
		writeFileSync(target, source);
	}
	writeFileSync(join(dir, "uncompilable.json"), JSON.stringify(rejected));
}

async function audit() {
	const mutants = await strykerMutants();
	const picked = (["killed", "survived"] as const).flatMap((verdict) =>
		mutants
			.filter(({ id }) => verdictOf(label, id) === verdict)
			.sort((a, b) => (hash(`audit${a.id}`) < hash(`audit${b.id}`) ? -1 : 1))
			.slice(0, 10)
			.map((mutant) => ({ mutant, verdict })),
	);
	const into = join(dir, "audit");
	rmSync(into, { recursive: true, force: true });
	mkdirSync(into, { recursive: true });
	const planFile = resolve(into, "plan.json");
	writeFileSync(planFile, JSON.stringify(planFor(mutants)));
	let agreed = 0;
	await inParallel(picked, async ({ mutant, verdict }) => {
		const { verdict: again } = await runSpliced(mutant, planFile, into);
		if (again === verdict) {
			agreed += 1;
			return;
		}
		console.log(`mutant ${mutant.id}: ${verdict}, but ${again} here`);
	});
	console.log(`${target}: ${agreed} of ${picked.length} verdicts agree`);
	process.exitCode = agreed === picked.length ? 0 : 1;
}

async function tryMutants() {
	const ids = values.ids.split(",");
	const mutants = (await mutantsOfTarget()).filter(({ id }) =>
		ids.includes(id),
	);
	const cases = globSync(values.only ?? "").map((file) => ({
		file,
		seconds: 10,
	}));
	if (mutants.length === 0 || cases.length === 0) {
		throw new Error("try needs --ids and --only with a test file.");
	}
	const into = mkdtempSync(join(tmpdir(), "pupa-mutation-"));
	const planFile = join(into, "plan.json");
	const byMutant = Object.fromEntries(ids.map((id) => [id, [...cases.keys()]]));
	writeFileSync(planFile, JSON.stringify({ cases, byMutant, skip }));
	await inParallel(mutants, async (mutant) => {
		const { verdict, refused } = await runSpliced(mutant, planFile, into);
		console.log(`${mutant.id} ${verdict} ${refused ?? ""}`);
	});
	rmSync(into, { recursive: true, force: true });
}

function squeeze(text: string) {
	return text.replace(/\s+/g, " ").slice(0, 110);
}

async function report() {
	const mutants = await mutantsOfTarget();
	const sealed = values.sql ? new Set<string>() : sealedUnits(mutants);
	function half({ kind, start }: Mutant) {
		if (kind === control) return "controls";
		return sealed.has(unitOf(start)) ? "sealed" : "open";
	}
	for (const [name, group] of Map.groupBy(mutants, half)) {
		if (name === "sealed" && !values.unseal) {
			console.log(`sealed: ${group.length} mutants, results withheld`);
			continue;
		}
		const counts = Map.groupBy(group, ({ id }) => verdictOf(label, id));
		const measured = group.filter(({ id }) => existsSync(recordOf(label, id)));
		console.log(
			`${name}: ${group.length} mutants, ${[...counts].map(([verdict, { length }]) => `${length} ${verdict}`).join(", ")}, ${measured.length} of them run under ${label}`,
		);
		for (const mutant of group) {
			const verdict = verdictOf(label, mutant.id);
			if (!missed.has(verdict)) continue;
			console.log(
				`${mutant.id} L${lineOf(mutant.start)} ${unitOf(mutant.start).split(":")[0]} ${verdict === "survived" ? "" : `${verdict.toUpperCase()} `}${mutant.kind}: ${squeeze(source.slice(mutant.start, mutant.end))}  =>  ${squeeze(mutant.replacement) || "(nothing)"}`,
			);
		}
	}
}

const commands: Record<string, () => Promise<void>> = {
	run,
	audit,
	typecheck,
	try: tryMutants,
	report,
};
const work = command === "cover" ? cover : commands[command ?? ""];
if (work !== undefined && (work === cover || source !== "")) {
	await withCleanDisk(work);
} else {
	console.error(usage);
	process.exitCode = 1;
}
