// Mutation check for the org permission matrix. Each mutant changes one thing
// in packages/contract/src/orgs.ts: one standing added to or removed from one
// rule of the policy table, one rule's capability dropped, or one switch
// turned. The script runs src/server/org-permissions.test.ts against every
// mutant in a copy of this checkout, uncommitted changes included, and
// expects it to fail. A mutant the matrix passes is a gap in the matrix or a
// cell no standing can reach. Exits 1 when any mutant survives.
//
//   node scripts/flip-policy.ts [--jobs 3]

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import pg from "pg";
import {
	Capability,
	policy,
	type Rule,
	type Standing,
	standingsOn,
} from "../packages/contract/src/orgs.ts";
import { stopTestPostgres, testAdminUrl } from "../src/server/test-postgres.ts";

const { values } = parseArgs({
	options: { jobs: { type: "string", default: "3" } },
});
const jobs = Number(values.jobs);
if (!Number.isInteger(jobs) || jobs < 1) {
	throw new Error("--jobs must be a whole number of 1 or more.");
}

const repo = fileURLToPath(new URL("..", import.meta.url));
const orgsFile = "packages/contract/src/orgs.ts";
const matrixTest = "src/server/org-permissions.test.ts";
const runLimitMs = 180_000;

// A mutant names the export of orgs.ts it changes and the value that export
// must then hold, which is checked before the matrix runs against it.
type Mutant = {
	name: string;
	source: string;
	changes: string;
	to: unknown;
};

const original = readFileSync(join(repo, orgsFile), "utf8");
const rules: Record<string, Rule> = policy;

const policyStart = "export const policy = {";
const policyEnd = "} as const satisfies Record<string, Rule>;";

// orgs.ts with its policy table written out from `table`.
const withPolicy = (name: string, table: Record<string, Rule>): Mutant => {
	const start = original.indexOf(policyStart);
	const end = original.indexOf(policyEnd, start);
	if (start < 0 || end < 0) {
		throw new Error(`${orgsFile} no longer has the policy table I rewrite.`);
	}
	const body = Object.entries(table)
		.map(([action, rule]) => `\t${action}: ${JSON.stringify(rule)},`)
		.join("\n");
	return {
		name,
		source: `${original.slice(0, start)}${policyStart}\n${body}\n${original.slice(end)}`,
		changes: "policy",
		to: table,
	};
};

// One standing in or out of `rule`. A rule takes only the standings its type
// allows (standingsOn), so a server-wide rule is never handed an org role.
const toggled = (rule: Rule, standing: Standing) => ({
	...rule,
	by: (rule.by as readonly Standing[]).includes(standing)
		? rule.by.filter((each) => each !== standing)
		: [...rule.by, standing],
});

const policyMutants: Mutant[] = Object.entries(rules).flatMap(
	([action, rule]) => [
		...standingsOn[rule.on].map((standing) =>
			withPolicy(
				`${action} ${(rule.by as readonly Standing[]).includes(standing) ? "-" : "+"} ${standing}`,
				{ ...rules, [action]: toggled(rule, standing) as Rule },
			),
		),
		...(rule.on === "server" || rule.needs === undefined
			? []
			: [
					withPolicy(`${action} without needs ${rule.needs}`, {
						...rules,
						[action]: { on: rule.on, by: rule.by },
					}),
				]),
	],
);

// orgs.ts with the one line that declares `name` set to `value`.
const withSwitch = (line: string, name: string, value: unknown): Mutant => {
	const declared = line.slice(0, line.lastIndexOf(" = "));
	return {
		name: `${name} = ${JSON.stringify(value)}`,
		source: original.replace(line, `${declared} = ${JSON.stringify(value)};`),
		changes: name,
		to: value,
	};
};

const booleanSwitches = [
	...original.matchAll(/^export const (\w+) = (true|false);$/gm),
];
const capabilitiesSwitch = original.match(
	/^export const newOrgCapabilities: readonly Capability\[\] = (\[.*\]);$/m,
);
if (booleanSwitches.length === 0 || capabilitiesSwitch === null) {
	throw new Error(`${orgsFile} no longer has the switches I turn.`);
}
const [capabilitiesLine, capabilitiesValue = "[]"] = capabilitiesSwitch;

const switchMutants: Mutant[] = [
	...booleanSwitches.map(([line, name = "", value]) =>
		withSwitch(line, name, value !== "true"),
	),
	withSwitch(
		capabilitiesLine,
		"newOrgCapabilities",
		(JSON.parse(capabilitiesValue) as unknown[]).length === 0
			? Capability.options
			: [],
	),
];

// Two controls bracket the mutants. The table written back unchanged must
// pass, or a failing mutant proves nothing about the cell it flipped. A table
// that lets nobody do anything must fail, or this script cannot see the
// matrix fail at all.
const unchangedControl = withPolicy(
	"control: the table rewritten unchanged",
	rules,
);
const emptiedControl = withPolicy(
	"control: every rule emptied",
	Object.fromEntries(
		Object.entries(rules).map(([action, { on }]) => [action, { on, by: [] }]),
	),
);
const mutants = [...policyMutants, ...switchMutants];

// Every tracked file and every untracked one git does not ignore.
const checkoutFiles = spawnSync(
	"git",
	["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
	{ cwd: repo, encoding: "utf8" },
)
	.stdout.split("\0")
	.filter((file) => file !== "" && existsSync(join(repo, file)));

const copyCheckout = (into: string) => {
	for (const file of checkoutFiles) {
		const [from, to] = [join(repo, file), join(into, file)];
		mkdirSync(dirname(to), { recursive: true });
		if (lstatSync(from).isSymbolicLink()) symlinkSync(readlinkSync(from), to);
		else copyFileSync(from, to);
	}
	for (const manifest of checkoutFiles.filter((file) =>
		/(^|\/)package\.json$/.test(file),
	)) {
		const modules = join(repo, dirname(manifest), "node_modules");
		if (existsSync(modules)) {
			symlinkSync(modules, join(into, dirname(manifest), "node_modules"));
		}
	}
};

const copies: string[] = [];
// Each import of a mutated orgs.ts gets its own URL, so none comes from cache.
let loads = 0;
// Each run leads its own process group, which holds the test file's process.
const runningGroups = new Set<number>();

const killGroup = (pid: number) => {
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		// The group has already exited.
	}
};

// Synchronous, so it finishes before embedded-postgres's own signal hook
// stops the cluster and exits.
const removeCopies = () => {
	for (const pid of runningGroups) killGroup(pid);
	for (const copy of copies) rmSync(copy, { recursive: true, force: true });
};

let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.once(signal, () => {
		interrupted = true;
		removeCopies();
	});
}

type Run = {
	exitCode: number | null;
	output: string;
	timedOut: boolean;
	ms: number;
};

const runMatrix = (cwd: string, adminUrl: string) =>
	new Promise<Run>((resolve) => {
		const started = performance.now();
		const child = spawn(
			process.execPath,
			["--test", "--test-reporter=spec", matrixTest],
			{
				cwd,
				env: { ...process.env, PUPA_TEST_ADMIN_URL: adminUrl },
				detached: true,
			},
		);
		const { pid } = child;
		if (pid !== undefined) runningGroups.add(pid);
		let output = "";
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			if (pid !== undefined) killGroup(pid);
		}, runLimitMs);
		child.stdout.on("data", (chunk) => {
			output += chunk;
		});
		child.stderr.on("data", (chunk) => {
			output += chunk;
		});
		child.on("close", (exitCode) => {
			clearTimeout(timer);
			if (pid !== undefined) runningGroups.delete(pid);
			resolve({ exitCode, output, timedOut, ms: performance.now() - started });
		});
	});

type Verdict = "killed" | "survived" | "timed out" | "unclear";

// The reporter's count of failed tests and the exit code must agree. Either
// alone has passed a failing test before, when a library's exit hook ended
// the test process early.
const verdictOf = ({ exitCode, output, timedOut }: Run): Verdict => {
	if (timedOut) return "timed out";
	const passed = Number(output.match(/^ℹ pass (\d+)$/m)?.[1]);
	const failed = Number(output.match(/^ℹ fail (\d+)$/m)?.[1]);
	if (failed > 0 && exitCode !== 0) return "killed";
	if (failed === 0 && passed > 0 && exitCode === 0) return "survived";
	return "unclear";
};

// The first sign of why the matrix failed: how many cells differ and the
// first of them, or the first assertion that stopped the test.
const whyFailed = (output: string) => {
	const cells = output.match(/(\d+) cells differ from the brief:\n\s*(.+)/);
	if (cells !== null) {
		return `${cells[1]} cells differ; first: ${cells[2]?.trim()}`;
	}
	const at = output.match(/org-permissions\.test\.ts:(\d+):\d+\)/)?.[1];
	const actual = output.match(/^\s*actual: (.*?),?$/m)?.[1];
	const expected = output.match(/^\s*expected: (.*?),?$/m)?.[1];
	const failing = output.match(/^✖ (.+?) \(\d/m)?.[1];
	return [
		failing,
		at === undefined ? undefined : `stopped at line ${at}`,
		actual === undefined ? undefined : `got ${actual}, expected ${expected}`,
	]
		.filter(Boolean)
		.join("; ");
};

type Result = { mutant: string; verdict: Verdict; why: string; ms: number };

const main = async () => {
	// A cluster of this script's own, so nothing outlives it.
	delete process.env.PUPA_TEST_ADMIN_URL;
	const adminUrl = await testAdminUrl();
	const sql = async (text: string) => {
		const client = new pg.Client({ connectionString: adminUrl });
		await client.connect();
		try {
			return (await client.query<{ datname: string }>(text)).rows;
		} finally {
			await client.end();
		}
	};

	// Each worker signs in to Postgres as its own role, so the databases one
	// run made are exactly the ones that role owns. Set up one at a time, so
	// a failure leaves no copy half made behind the cleanup.
	const tag = randomBytes(4).toString("hex");
	const workers: { role: string; url: string; copy: string }[] = [];
	for (let index = 0; index < jobs; index += 1) {
		const copy = mkdtempSync(join(tmpdir(), "pupa-flip-policy-"));
		copies.push(copy);
		copyCheckout(copy);
		const role = `flip_${tag}_${index}`;
		await sql(`CREATE ROLE ${role} LOGIN CREATEDB PASSWORD '${role}'`);
		const url = new URL(adminUrl);
		url.username = role;
		url.password = role;
		workers.push({ role, url: url.toString(), copy });
	}

	const runMutant = async (
		worker: (typeof workers)[number],
		mutant: Mutant,
	): Promise<Run> => {
		const file = join(worker.copy, orgsFile);
		writeFileSync(file, mutant.source);
		loads += 1;
		const loaded: Record<string, unknown> = await import(
			`${pathToFileURL(file).href}?load=${loads}`
		);
		if (JSON.stringify(loaded[mutant.changes]) !== JSON.stringify(mutant.to)) {
			throw new Error(
				`${mutant.name}: the copy's ${mutant.changes} does not hold the change, so the matrix's answer to it would mean nothing.`,
			);
		}
		const run = await runMatrix(worker.copy, worker.url);
		for (const { datname } of await sql(
			`SELECT datname FROM pg_database WHERE datdba = '${worker.role}'::regrole`,
		)) {
			await sql(`DROP DATABASE "${datname}" WITH (FORCE)`);
		}
		return run;
	};

	const [first] = workers;
	if (first === undefined) throw new Error("No worker started.");
	for (const [control, wanted] of [
		[unchangedControl, "survived"],
		[emptiedControl, "killed"],
	] as const) {
		const run = await runMutant(first, control);
		const verdict = verdictOf(run);
		if (verdict !== wanted) {
			process.stdout.write(run.output);
			throw new Error(
				`${control.name}: the matrix ${verdict === "killed" ? "failed" : "passed"} (${verdict}), so no mutant can be judged. Its output is above.`,
			);
		}
		console.log(
			`${control.name}: ${verdict} as it should be, ${(run.ms / 1000).toFixed(1)} s${verdict === "killed" ? `; ${whyFailed(run.output)}` : ""}`,
		);
	}
	console.log(`running ${mutants.length} mutants on ${jobs} workers`);

	const results: Result[] = [];
	const queue = mutants.entries();
	await Promise.all(
		workers.map(async (worker) => {
			for (const [index, mutant] of queue) {
				if (interrupted) return;
				let run = await runMutant(worker, mutant);
				// A run cut off by the time limit says nothing; try it once more.
				if (run.timedOut && !interrupted) run = await runMutant(worker, mutant);
				const verdict = verdictOf(run);
				results[index] = {
					mutant: mutant.name,
					verdict,
					why: verdict === "killed" ? whyFailed(run.output) : "",
					ms: run.ms,
				};
				console.log(
					`${String(results.filter(Boolean).length).padStart(3)}/${mutants.length} ${verdict.padEnd(9)} ${mutant.name}`,
				);
			}
		}),
	);
	if (interrupted) return 130;

	const width = Math.max(...results.map(({ mutant }) => mutant.length));
	console.log(
		`\n${"mutant".padEnd(width)}  verdict    seconds  why the matrix failed`,
	);
	for (const { mutant, verdict, why, ms } of results) {
		console.log(
			`${mutant.padEnd(width)}  ${verdict.padEnd(9)}  ${(ms / 1000).toFixed(1).padStart(7)}  ${why}`,
		);
	}
	const count = (verdict: Verdict) =>
		results.filter((result) => result.verdict === verdict).length;
	console.log(
		`\n${results.length} mutants: ${count("killed")} killed, ${count("survived")} survived, ${count("timed out")} timed out, ${count("unclear")} unclear`,
	);
	return count("killed") === results.length ? 0 : 1;
};

try {
	process.exitCode = await main();
} catch (error) {
	// After an interrupt the cluster is gone, and the errors that follow
	// say only that.
	if (!interrupted) console.error(error);
	process.exitCode = interrupted ? 130 : 1;
} finally {
	removeCopies();
	await stopTestPostgres();
}
