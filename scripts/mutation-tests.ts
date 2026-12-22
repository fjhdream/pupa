import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { testArguments } from "./mutation-hook.ts";

// Stryker names the mutant in __STRYKER_ACTIVE_MUTANT__. Without it this is
// Stryker's dry run, so the quick files must pass on the unmutated code.
//
// A run that hangs also exits 1, because Stryker's command runner only knows
// pass and fail.
export interface TestCase {
	file: string;
	// Absent when only the whole file is known to reach the code, for example
	// through a server it starts in another process.
	name?: string;
	seconds: number;
	tests?: number;
}
export interface Plan {
	cases: TestCase[];
	// Indexes into cases. A mutant that this run leaves out is null.
	byMutant: Record<string, number[] | null>;
	skip: string;
}
export interface TestRun {
	file: string;
	// Vanished: a test reported nothing and the file still passed. That happens
	// when a promise never settles in a file that loads test-postgres.ts, whose
	// exit hook ends the process with code 0.
	result: "pass" | "fail" | "timeout" | "vanished";
	seconds: number;
	// Postgres refused the mutated statement, so the failure proves nothing.
	refused?: string;
	flaky?: boolean;
	failed?: string[];
}

const preload = join(import.meta.dirname, "mutation-hook.ts");

const refusal =
	/(?:syntax error at|could not determine data type|operator does not exist|argument of \w+ must be|types \w+ and \w+ cannot)[^\n]*/;

const planFile = process.env.PUPA_MUTATION_PLAN;
if (planFile === undefined) throw new Error("PUPA_MUTATION_PLAN is not set.");
const plan: Plan = JSON.parse(readFileSync(planFile, "utf8"));
const mutant = process.env.__STRYKER_ACTIVE_MUTANT__;

function namesOf(cases: TestCase[]) {
	const names = cases.flatMap(({ name }) => (name === undefined ? [] : [name]));
	return names.length === cases.length ? names : [];
}

function expectedOf(cases: TestCase[]) {
	const whole = cases.find(({ name }) => name === undefined);
	return whole ? (whole.tests ?? 1) : cases.length;
}

function runFile(file: string, cases: TestCase[]): Promise<TestRun> {
	return new Promise((done, reject) => {
		const started = performance.now();
		const child = spawn(
			process.execPath,
			testArguments(file, plan.skip, namesOf(cases)),
			{
				stdio: ["ignore", "pipe", "pipe"],
				// Through the environment, so that a server the test starts loads the
				// mutant too.
				env: { ...process.env, NODE_OPTIONS: `--import=${preload}` },
			},
		);
		let output = "";
		for (const stream of [child.stdout, child.stderr]) {
			stream.setEncoding("utf8").on("data", (text: string) => {
				output += text;
			});
		}
		let timedOut = false;
		const timer = setTimeout(
			() => {
				timedOut = true;
				// The runner stops the process of the test file too.
				child.kill("SIGTERM");
			},
			20_000 + secondsOf(cases) * 5000,
		);
		child.once("error", reject);
		child.once("close", (code) => {
			clearTimeout(timer);
			const refused = code === 0 ? undefined : refusal.exec(output)?.[0];
			// A file in which no test ran reports itself as one test that passed.
			const reports = [...output.matchAll(/^(not )?ok \d+ - (.*)$/gm)].filter(
				([, , name]) => name !== file && name !== resolve(file),
			);
			const passed = reports.length < expectedOf(cases) ? "vanished" : "pass";
			const failed = reports.flatMap(([, not, name = ""]) =>
				not ? [name] : [],
			);
			done({
				file,
				result: timedOut ? "timeout" : code === 0 ? passed : "fail",
				seconds: (performance.now() - started) / 1000,
				...(refused === undefined ? {} : { refused }),
				...(failed.length === 0 ? {} : { failed }),
			});
		});
	});
}

// Tests that start real programs and wait for real timeouts fail now and then
// on a busy machine. Only the same failure twice says something about a mutant.
async function runTwiceIfFailing(
	file: string,
	cases: TestCase[],
): Promise<TestRun> {
	const first = await runFile(file, cases);
	if (first.result === "pass" || first.result === "vanished") return first;
	const second = await runFile(file, cases);
	if (second.result === "fail") {
		if (first.result === "timeout") return first;
		const { failed } = second;
		const same = first.failed?.some((name) => failed?.includes(name)) ?? true;
		return same ? second : { ...second, result: "pass", flaky: true };
	}
	return second.result === "pass" ? { ...second, flaky: true } : second;
}

function secondsOf(cases: TestCase[]) {
	return cases.reduce((sum, { seconds }) => sum + seconds, 0);
}

function record(file: string, runs: TestRun[]) {
	if (mutant === undefined) return;
	const dir = join(dirname(file), "runs");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${mutant}.json`), JSON.stringify(runs));
}

const chosen =
	mutant === undefined
		? plan.cases.flatMap(({ name, seconds }, index) =>
				name === undefined && seconds < 5 ? [index] : [],
			)
		: plan.byMutant[mutant];
if (chosen === undefined) throw new Error(`No plan for mutant ${mutant}.`);
if (chosen === null) process.exit(0);
const files = [
	...Map.groupBy(
		chosen.flatMap((index) => plan.cases[index] ?? []),
		({ file }) => file,
	),
].sort(([, a], [, b]) => secondsOf(a) - secondsOf(b));
const runs: TestRun[] = [];
for (const [file, cases] of files) {
	const run = await runTwiceIfFailing(file, cases);
	runs.push(run);
	console.log(`${run.result} ${run.seconds.toFixed(1)} s ${run.file}`);
	if (run.result !== "pass") break;
}
record(planFile, runs);
const last = runs.at(-1)?.result ?? "pass";
process.exit(last === "pass" || last === "vanished" ? 0 : 1);
