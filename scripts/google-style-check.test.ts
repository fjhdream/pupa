import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type BaselineData,
	evaluateAgainstBaseline,
	runGoogleStyleCheck,
	scanSourceForGoogleStyle,
	shrinkBaseline,
} from "./google-style-check.ts";
import { installGitHooks } from "./setup-hooks.ts";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const biomeBin = join(repoRoot, "node_modules", ".bin", "biome");
const biomeConfigPath = join(repoRoot, "biome.json");

interface BiomePluginDiagnostic {
	readonly category?: string;
	readonly message?: string;
}

interface BiomeLintOutput {
	readonly diagnostics?: readonly BiomePluginDiagnostic[];
}

function withTempDir<T>(prefix: string, work: (dir: string) => T): T {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	try {
		return work(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function runBiomeWithPlugins(
	dir: string,
	filename: string,
	source: string,
): { readonly status: number | null; readonly pluginMessages: string[] } {
	const filePath = join(dir, filename);
	writeFileSync(filePath, source, "utf8");
	const res = spawnSync(
		biomeBin,
		[
			"lint",
			`--config-path=${biomeConfigPath}`,
			"--vcs-enabled=false",
			"--reporter=json",
			filePath,
		],
		{
			cwd: repoRoot,
			encoding: "utf8",
		},
	);
	const parsed = JSON.parse(res.stdout) as BiomeLintOutput;
	const pluginMessages = (parsed.diagnostics ?? [])
		.filter((diag) => diag.category === "plugin")
		.map((diag) => diag.message ?? "");
	return { status: res.status, pluginMessages };
}

function ruleIdsFor(source: string, filePath = "src/example.ts"): string[] {
	return scanSourceForGoogleStyle(source, filePath)
		.map((v) => v.ruleId)
		.sort();
}

test("GritQL plugins reject ES #private, import() types, <T> assertions, and non-literal unary +", () => {
	withTempDir("pupa-grit-plugins-", (dir) => {
		const badHashPrivate = runBiomeWithPlugins(
			dir,
			"bad-hash.ts",
			"export class Box {\n\treadonly #secret = 1;\n\tread(): number {\n\t\treturn this.#secret;\n\t}\n}\n",
		);
		assert.equal(badHashPrivate.status, 1);
		assert.equal(badHashPrivate.pluginMessages.length, 1);

		const goodPrivate = runBiomeWithPlugins(
			dir,
			"good-private.ts",
			"export class Box {\n\tprivate readonly secret = 1;\n\tread(): number {\n\t\treturn this.secret;\n\t}\n}\n",
		);
		assert.equal(goodPrivate.status, 0);
		assert.deepEqual(goodPrivate.pluginMessages, []);

		const badImportType = runBiomeWithPlugins(
			dir,
			"bad-import-type.ts",
			'export type FileStats = import("node:fs").Stats;\n',
		);
		assert.equal(badImportType.status, 1);
		assert.equal(badImportType.pluginMessages.length, 1);

		const goodImportType = runBiomeWithPlugins(
			dir,
			"good-import-type.ts",
			'import type { Stats } from "node:fs";\nexport type FileStats = Stats;\n',
		);
		assert.equal(goodImportType.status, 0);
		assert.deepEqual(goodImportType.pluginMessages, []);

		const badAngleAssertion = runBiomeWithPlugins(
			dir,
			"bad-angle.ts",
			"export function cast(value: unknown): string {\n\treturn <string>value;\n}\n",
		);
		assert.equal(badAngleAssertion.status, 1);
		assert.equal(badAngleAssertion.pluginMessages.length, 1);

		const goodAsAssertion = runBiomeWithPlugins(
			dir,
			"good-as.ts",
			"export function cast(value: unknown): string {\n\treturn value as string;\n}\n",
		);
		assert.equal(goodAsAssertion.status, 0);
		assert.deepEqual(goodAsAssertion.pluginMessages, []);

		const badUnaryPlus = runBiomeWithPlugins(
			dir,
			"bad-unary-plus.ts",
			"export function toNum(raw: string): number {\n\treturn +raw;\n}\n",
		);
		assert.equal(badUnaryPlus.status, 1);
		assert.equal(badUnaryPlus.pluginMessages.length, 1);

		const goodNumericLiteralPlus = runBiomeWithPlugins(
			dir,
			"good-unary-plus.ts",
			"export const positiveOne = +1;\nexport function sum(a: number, b: number): number {\n\treturn a + b;\n}\n",
		);
		assert.equal(goodNumericLiteralPlus.status, 0);
		assert.deepEqual(goodNumericLiteralPlus.pluginMessages, []);
	});
});

test("scanner catches enforce-mode rules and honors Google-permitted exceptions", () => {
	assert.deepEqual(ruleIdsFor("export let mutableCount = 1;\n"), [
		"export-let",
	]);
	assert.deepEqual(ruleIdsFor("export const { a, b } = { a: 1, b: 2 };\n"), [
		"export-destructuring",
	]);
	assert.deepEqual(ruleIdsFor("export const [first] = [1];\n"), [
		"export-destructuring",
	]);

	assert.deepEqual(ruleIdsFor("const a = parseInt(raw);\n"), [
		"decimal-parse-int",
	]);
	assert.deepEqual(ruleIdsFor("const a = parseInt(raw, 10);\n"), [
		"decimal-parse-int",
	]);
	assert.deepEqual(ruleIdsFor("const a = Number.parseInt(raw, 10);\n"), [
		"decimal-parse-int",
	]);
	assert.deepEqual(ruleIdsFor("const hex = Number.parseInt(raw, 16);\n"), []);
	assert.deepEqual(
		ruleIdsFor("const custom = parser.parseInt(raw, 10);\n"),
		[],
	);

	assert.deepEqual(ruleIdsFor("// @ts-nocheck\nexport const x = 1;\n"), [
		"ts-nocheck",
	]);
	assert.deepEqual(
		ruleIdsFor(
			"// @ts-expect-error intentional\nconst x: number = 'a';\n",
			"src/prod.ts",
		),
		["ts-expect-error-in-prod"],
	);
	assert.deepEqual(
		ruleIdsFor(
			"// @ts-expect-error intentional\nconst x: number = 'a';\n",
			"src/prod.test.ts",
		),
		[],
	);

	assert.deepEqual(ruleIdsFor("/* line 1\n * line 2\n */\nconst x = 1;\n"), [
		"multiline-block-comment",
	]);
	assert.deepEqual(
		ruleIdsFor("/**\n * JSDoc summary.\n */\nconst x = 1;\n"),
		[],
	);
	assert.deepEqual(ruleIdsFor("const x = fn(/* force= */ true);\n"), []);

	assert.deepEqual(
		ruleIdsFor(
			"/**\n * @param {string} name\n */\nfunction greet(name: string): void {}\n",
		),
		["jsdoc-type-tag"],
	);
	assert.deepEqual(
		ruleIdsFor(
			"/**\n * @param name User display name.\n */\nfunction greet(name: string): void {}\n",
		),
		[],
	);

	assert.deepEqual(ruleIdsFor("interface IUser { readonly id: string; }\n"), [
		"i-prefix-interface",
	]);
	assert.deepEqual(ruleIdsFor("interface Item { readonly id: string; }\n"), []);

	assert.deepEqual(ruleIdsFor("const value_ = 1;\n"), ["trailing-underscore"]);
	assert.deepEqual(
		ruleIdsFor("function f(arg_: number): number { return arg_; }\n"),
		["trailing-underscore"],
	);
	assert.deepEqual(
		ruleIdsFor("const { a: _, b: __, c: ___ } = { a: 1, b: 2, c: 3 };\n"),
		[],
	);

	assert.deepEqual(
		ruleIdsFor(
			"class Foo {\n\tprivate _secret = 1;\n\tprivate _run(): void {}\n}\n",
		),
		["leading-underscore-member", "leading-underscore-member"],
	);
	assert.deepEqual(
		ruleIdsFor(
			"class Foo {\n\tprivate readonly secret = 1;\n\tprivate run(): void {}\n}\n",
		),
		[],
	);
});

test("scanner handles baseline rules, Google exceptions, and ignores strings/comments/regex/JSX text", () => {
	assert.deepEqual(ruleIdsFor("const x = parseFloat(raw);\n"), ["parse-float"]);
	assert.deepEqual(ruleIdsFor("const x = Number.parseFloat(raw);\n"), [
		"parse-float",
	]);
	assert.deepEqual(ruleIdsFor("const x = ok ? parseFloat(raw) : 0;\n"), [
		"parse-float",
	]);
	assert.deepEqual(ruleIdsFor("const x = 2 * parseFloat(raw);\n"), [
		"parse-float",
	]);
	assert.deepEqual(
		ruleIdsFor(
			[
				"export interface Parser {",
				"\tparseFloat(value: string): number;",
				"\tparseInt(value: string, radix: number): number;",
				"\tif(cond: boolean): void;",
				"}",
				"export const parser = {",
				"\tparseFloat(value: string) { return Number(value); },",
				"\tparseInt(value: string): number { return Number(value); },",
				"\tcatch() {},",
				"};",
			].join("\n"),
		),
		[],
	);

	assert.deepEqual(ruleIdsFor("type MaybeName = string | null;\n"), [
		"nullable-type-alias",
	]);
	assert.deepEqual(ruleIdsFor("type OptCount = number | undefined;\n"), [
		"nullable-type-alias",
	]);
	assert.deepEqual(
		ruleIdsFor("type MaybeFn = ((key: string) => string) | undefined;\n"),
		["nullable-type-alias"],
	);
	assert.deepEqual(
		ruleIdsFor("export type Lookup = (key: string) => string | undefined;\n"),
		[],
	);
	assert.deepEqual(
		ruleIdsFor("export type GenericLookup = <T>(key: T) => T | null;\n"),
		[],
	);
	assert.deepEqual(
		ruleIdsFor("type RecordRow = { readonly name: string | null };\n"),
		[],
	);

	assert.deepEqual(ruleIdsFor("const a: Array<string> = [];\n"), [
		"array-simple",
	]);
	assert.deepEqual(ruleIdsFor("const a: ReadonlyArray<Foo.Bar> = [];\n"), [
		"array-simple",
	]);
	assert.deepEqual(ruleIdsFor("const a: (string | number)[] = [];\n"), [
		"array-simple",
	]);
	assert.deepEqual(ruleIdsFor("const a: { id: string }[] = [];\n"), [
		"array-simple",
	]);
	assert.deepEqual(ruleIdsFor("const a: Record<string, unknown>[] = [];\n"), [
		"array-simple",
	]);
	assert.deepEqual(ruleIdsFor("const a: [string, number][] = [];\n"), [
		"array-simple",
	]);
	assert.deepEqual(ruleIdsFor('const a: Foo["bar"][] = [];\n'), [
		"array-simple",
	]);
	assert.deepEqual(
		ruleIdsFor(
			"const a: string[] = [];\nconst b: readonly number[] = [];\nconst c: string[][] = [];\nconst d: Foo.Bar[][][] = [];\nconst e: Array<string | number> = [];\nconst f: Array<{ id: string }> = [];\nconst g: ReadonlyArray<Record<string, unknown>> = [];\n",
		),
		[],
	);

	assert.deepEqual(ruleIdsFor("try { work(); } catch {}\n"), ["empty-catch"]);
	assert.deepEqual(
		ruleIdsFor(
			"try { work(); } catch {\n\t// Expected when file does not exist.\n}\n",
		),
		[],
	);

	assert.deepEqual(ruleIdsFor("if (ready) return;\n"), []);
	assert.deepEqual(ruleIdsFor("if (ready)\n\treturn;\n"), [
		"multiline-unbraced",
	]);
	assert.deepEqual(ruleIdsFor("if (ready) a();\nelse b();\n"), [
		"multiline-unbraced",
		"multiline-unbraced",
	]);
	assert.deepEqual(ruleIdsFor("for (const x of items) run(x);\n"), [
		"multiline-unbraced",
	]);
	assert.deepEqual(ruleIdsFor("while (ok) step();\n"), ["multiline-unbraced"]);
	assert.deepEqual(ruleIdsFor("do {\n\tstep();\n} while (ok);\n"), []);

	const literalHeavy = [
		'const msg = "export let x = parseInt(a, 10); parseFloat(b); catch {}";',
		"const re = /export let|catch\\s*\\{\\}|@ts-nocheck/;",
		"// export let x = parseInt(y, 10);",
		`const tpl = \`prefix \${parseInt(raw, 10)} suffix\`;`,
	].join("\n");
	assert.deepEqual(ruleIdsFor(literalHeavy), ["decimal-parse-int"]);

	const tsxSource = [
		"export function Banner(): unknown {",
		"\treturn <p>Don't call parseInt(x, 10) or /* block\ncomment */ here</p>;",
		"}",
	].join("\n");
	assert.deepEqual(ruleIdsFor(tsxSource, "web/src/Banner.tsx"), []);

	const tsxGenericArrows = [
		"const identity = <T,>(x: T): T => x;",
		"const constrained = <Open extends { readonly id: string }>(v: Open): string => v.id;",
		"type Mapper = <T>(value: T) => T;",
		'export const view = <Select<string> value="ok" />;',
		'export const nested = <Select<Map<string, (x: number) => void>> value="ok" />;',
		"export let mutable = 1;",
		"const num = parseFloat(raw);",
	].join("\n");
	assert.deepEqual(ruleIdsFor(tsxGenericArrows, "web/src/Generic.tsx"), [
		"export-let",
		"parse-float",
	]);

	const propertyKeywords = [
		"export interface Config {",
		"\treadonly else: string;",
		"\treadonly do?: boolean;",
		"\treadonly for: number;",
		"}",
		'export const options = { else: "ok", do: true, while: 1 };',
		"export const read = options?.else;",
	].join("\n");
	assert.deepEqual(ruleIdsFor(propertyKeywords, "src/config.ts"), []);
});

test("CLI --staged checks git index snapshots rather than working-tree files", () => {
	withTempDir("pupa-google-staged-", (dir) => {
		execFileSync("git", ["init", "-q"], { cwd: dir });
		mkdirSync(join(dir, "lint"), { recursive: true });
		mkdirSync(join(dir, "scripts"), { recursive: true });
		cpSync(
			join(repoRoot, "lint", "biome-google-strict.json"),
			join(dir, "lint", "biome-google-strict.json"),
		);
		writeFileSync(join(dir, "scripts", "google-style-baseline.json"), "{}\n");
		symlinkSync(join(repoRoot, "node_modules"), join(dir, "node_modules"));

		const filePath = join(dir, "partial.ts");
		writeFileSync(
			filePath,
			"export let mutable = 1;\nexport type BadObj = { readonly a: number };\n",
			"utf8",
		);
		execFileSync("git", ["add", "partial.ts"], { cwd: dir });
		writeFileSync(
			filePath,
			"export interface GoodObj {\n\treadonly a: number;\n}\nexport const immutable = 1;\n",
			"utf8",
		);
		const stagedBad = runGoogleStyleCheck(["--staged"], dir);
		assert.equal(stagedBad.exitCode, 1);
		assert.match(stagedBad.output, /export-let/);
		assert.match(stagedBad.output, /biome\/useConsistentTypeDefinitions/);

		execFileSync("git", ["add", "partial.ts"], { cwd: dir });
		writeFileSync(
			filePath,
			"export let unstagedBad = 1;\nexport type UnstagedObj = { readonly a: number };\n",
			"utf8",
		);
		const stagedGood = runGoogleStyleCheck(["--staged"], dir);
		assert.equal(stagedGood.exitCode, 0);
	});
});

test("baseline gate blocks new files and regressions, detects stale entries, and shrinks strictly downward", () => {
	const baseline: BaselineData = {
		"empty-catch": {
			"src/legacy.ts": 2,
			"src/deleted.ts": 1,
		},
	};

	const equalEval = evaluateAgainstBaseline(
		[
			{ ruleId: "empty-catch", file: "src/legacy.ts", line: 10, detail: "a" },
			{ ruleId: "empty-catch", file: "src/legacy.ts", line: 20, detail: "b" },
			{ ruleId: "empty-catch", file: "src/deleted.ts", line: 5, detail: "c" },
		],
		baseline,
	);
	assert.deepEqual(equalEval.failures, []);

	const regressedEval = evaluateAgainstBaseline(
		[
			{ ruleId: "empty-catch", file: "src/legacy.ts", line: 10, detail: "a" },
			{ ruleId: "empty-catch", file: "src/legacy.ts", line: 20, detail: "b" },
			{ ruleId: "empty-catch", file: "src/legacy.ts", line: 30, detail: "c" },
			{ ruleId: "empty-catch", file: "src/deleted.ts", line: 5, detail: "d" },
		],
		baseline,
	);
	assert.equal(regressedEval.failures.length, 1);
	assert.match(regressedEval.failures[0] ?? "", /exceeds baseline 2/);

	const newFileEval = evaluateAgainstBaseline(
		[{ ruleId: "empty-catch", file: "src/brand-new.ts", line: 4, detail: "x" }],
		baseline,
		{ checkStale: false, checkedFiles: new Set(["src/brand-new.ts"]) },
	);
	assert.equal(newFileEval.failures.length, 1);
	assert.match(newFileEval.failures[0] ?? "", /not in baseline/);

	const reducedViolations = [
		{ ruleId: "empty-catch", file: "src/legacy.ts", line: 10, detail: "a" },
	];
	const defaultReduced = evaluateAgainstBaseline(reducedViolations, baseline, {
		checkStale: true,
	});
	assert.equal(defaultReduced.staleEntries.length, 2);
	assert.equal(defaultReduced.failures.length, 2);

	const stagedReduced = evaluateAgainstBaseline(reducedViolations, baseline, {
		checkStale: false,
		checkedFiles: new Set(["src/legacy.ts"]),
	});
	assert.deepEqual(stagedReduced.failures, []);
	assert.equal(stagedReduced.staleEntries.length, 1);

	const shrunk = shrinkBaseline(
		baseline,
		{
			"empty-catch": {
				"src/legacy.ts": 1,
				"src/new-file.ts": 5,
			},
		},
		new Set(["src/legacy.ts", "src/new-file.ts"]),
	);
	assert.deepEqual(shrunk.next, {
		"empty-catch": {
			"src/legacy.ts": 1,
		},
	});
	assert.equal(shrunk.loweredEntries, 1);
	assert.equal(shrunk.removedFiles, 1);

	const neverRaises = shrinkBaseline(
		{ "empty-catch": { "src/legacy.ts": 2 } },
		{ "empty-catch": { "src/legacy.ts": 9 } },
		new Set(["src/legacy.ts"]),
	);
	assert.deepEqual(neverRaises.next, {
		"empty-catch": { "src/legacy.ts": 2 },
	});
});

test("CLI --files mode enforces both scanner and Biome strict rules end to end", () => {
	withTempDir("pupa-google-cli-", (dir) => {
		const badFile = join(dir, "bad.ts");
		writeFileSync(
			badFile,
			"export type BadObj = { readonly a: number };\nexport const badFn = (): number => 1;\nexport let x = 2;\n",
			"utf8",
		);
		const badRes = runGoogleStyleCheck(
			["--files", badFile, "--no-baseline"],
			repoRoot,
		);
		assert.equal(badRes.exitCode, 1);
		assert.match(badRes.output, /export-let/);
		assert.match(badRes.output, /biome\/useConsistentTypeDefinitions/);
		assert.match(badRes.output, /biome\/useConsistentFunctionStyle/);

		const goodFile = join(dir, "good.ts");
		writeFileSync(
			goodFile,
			"export interface GoodObj {\n\treadonly a: number;\n}\n\nexport function goodFn(input: GoodObj): number {\n\treturn input.a;\n}\n",
			"utf8",
		);
		const goodRes = runGoogleStyleCheck(
			["--files", goodFile, "--no-baseline"],
			repoRoot,
		);
		assert.equal(goodRes.exitCode, 0);

		const untouchedFile = join(dir, "untouched.ts");
		writeFileSync(untouchedFile, "export const kept = 1;\n", "utf8");
		const missingFile = join(dir, "deleted.ts");
		const baselinePath = join(dir, "baseline.json");
		writeFileSync(
			baselinePath,
			`${JSON.stringify(
				{
					"empty-catch": {
						[goodFile]: 3,
						[untouchedFile]: 2,
						[missingFile]: 1,
					},
				},
				null,
				"\t",
			)}\n`,
			"utf8",
		);
		const shrinkRes = runGoogleStyleCheck(
			["--files", goodFile, "--baseline", baselinePath, "--shrink-baseline"],
			repoRoot,
		);
		assert.equal(shrinkRes.exitCode, 0);
		assert.deepEqual(JSON.parse(readFileSync(baselinePath, "utf8")), {
			"empty-catch": {
				[untouchedFile]: 2,
			},
		});
	});
});

test("installGitHooks is idempotent in a git repo and skips safely in CI or non-git dirs", () => {
	withTempDir("pupa-hooks-non-git-", (nonGitDir) => {
		const noGit = installGitHooks({ repoRoot: nonGitDir, env: {} });
		assert.equal(noGit.status, "skipped-no-git");

		const ciSkip = installGitHooks({
			repoRoot: nonGitDir,
			env: { CI: "true" },
		});
		assert.equal(ciSkip.status, "skipped-ci");
	});

	withTempDir("pupa-hooks-git-", (gitDir) => {
		execFileSync("git", ["init", "-q"], { cwd: gitDir });
		const hooksDir = join(gitDir, ".githooks");
		mkdirSync(hooksDir, { recursive: true });
		const preCommit = join(hooksDir, "pre-commit");
		const prePush = join(hooksDir, "pre-push");
		writeFileSync(preCommit, "#!/usr/bin/env sh\nexit 0\n", "utf8");
		writeFileSync(prePush, "#!/usr/bin/env sh\nexit 0\n", "utf8");

		const first = installGitHooks({ repoRoot: gitDir, env: {} });
		assert.equal(first.status, "installed");
		assert.equal(first.hooksPath, ".githooks");

		const configured = execFileSync(
			"git",
			["config", "--local", "--get", "core.hooksPath"],
			{ cwd: gitDir, encoding: "utf8" },
		).trim();
		assert.equal(configured, ".githooks");
		assert.equal((statSync(preCommit).mode & 0o111) !== 0, true);
		assert.equal((statSync(prePush).mode & 0o111) !== 0, true);

		const second = installGitHooks({ repoRoot: gitDir, env: {} });
		assert.equal(second.status, "unchanged");

		const ciInGit = installGitHooks({
			repoRoot: gitDir,
			env: { CI: "1" },
		});
		assert.equal(ciInGit.status, "skipped-ci");
	});
});
