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

interface GoogleCheckJsonOutput {
	readonly checkedFiles: number;
	readonly totalViolations: number;
	readonly failures: readonly string[];
	readonly countsByRuleAndFile: BaselineData;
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

function checkSnippetRules(
	source: string,
	filename = "example.ts",
): Record<string, number> {
	return withTempDir("pupa-google-rule-", (dir) => {
		const filePath = join(dir, filename);
		writeFileSync(filePath, source, "utf8");
		const res = runGoogleStyleCheck(
			["--files", filePath, "--no-baseline", "--json"],
			repoRoot,
		);
		const parsed = JSON.parse(res.output) as GoogleCheckJsonOutput;
		const counts: Record<string, number> = {};
		for (const [ruleId, files] of Object.entries(parsed.countsByRuleAndFile)) {
			const total = Object.values(files).reduce((sum, n) => sum + n, 0);
			if (total > 0) {
				counts[ruleId] = total;
			}
		}
		return counts;
	});
}

test("biome.json GritQL plugins reject all 11 zero-tolerance AST patterns and accept valid code", () => {
	withTempDir("pupa-grit-plugins-", (dir) => {
		const cases: ReadonlyArray<{
			readonly name: string;
			readonly bad: string;
			readonly good: string;
		}> = [
			{
				name: "hash-private",
				bad: "export class Box {\n\treadonly #secret = 1;\n\tread(): number {\n\t\treturn this.#secret;\n\t}\n}\n",
				good: "export class Box {\n\tprivate readonly secret = 1;\n\tread(): number {\n\t\treturn this.secret;\n\t}\n}\n",
			},
			{
				name: "import-type-node",
				bad: 'export type FileStats = import("node:fs").Stats;\n',
				good: 'import type { Stats } from "node:fs";\nexport type FileStats = Stats;\n',
			},
			{
				name: "angle-bracket",
				bad: "export function cast(value: unknown): string {\n\treturn <string>value;\n}\n",
				good: "export function cast(value: unknown): string {\n\treturn value as string;\n}\n",
			},
			{
				name: "unary-plus",
				bad: "export function toNum(raw: string): number {\n\treturn +raw;\n}\n",
				good: "export const positiveOne = +1;\nexport function sum(a: number, b: number): number {\n\treturn a + b;\n}\n",
			},
			{
				name: "mutable-export",
				bad: "export let count = 1;\ncount = 2;\n",
				good: "export const count = 1;\n",
			},
			{
				name: "export-destructuring",
				bad: "export const { a } = { a: 1 };\n",
				good: "const obj = { a: 1 };\nexport const a = obj.a;\n",
			},
			{
				name: "parse-float",
				bad: "export function read(raw: string): number {\n\treturn parseFloat(raw);\n}\n",
				good: "export interface Parser {\n\tparseFloat(value: string): number;\n}\nexport function read(raw: string): number {\n\treturn Number(raw);\n}\n",
			},
			{
				name: "decimal-parse-int",
				bad: "export function read(raw: string): number {\n\treturn Number.parseInt(raw, 10);\n}\n",
				good: "export function readHex(raw: string): number {\n\treturn Number.parseInt(raw, 16);\n}\n",
			},
			{
				name: "i-prefix-interface",
				bad: "export interface IUser {\n\treadonly id: string;\n}\n",
				good: "export interface Item {\n\treadonly id: string;\n}\n",
			},
			{
				name: "leading-underscore-member",
				bad: "export class Foo {\n\tprivate readonly _secret = 1;\n\tread(): number {\n\t\treturn this._secret;\n\t}\n}\n",
				good: 'export const config = { class: { _id: "x" } };\nexport interface Config {\n\treadonly class: { readonly _id: string };\n}\n',
			},
			{
				name: "trailing-underscore",
				bad: "export const value_ = 1;\n",
				good: "export function discard(input: { readonly a: number; readonly b: number }): number {\n\tconst { a: _, b: __ } = input;\n\tvoid _;\n\tvoid __;\n\treturn 1;\n}\n",
			},
		];

		for (const item of cases) {
			const badRes = runBiomeWithPlugins(dir, `bad-${item.name}.ts`, item.bad);
			assert.equal(badRes.status, 1, `expected bad ${item.name} to fail`);
			assert.ok(
				badRes.pluginMessages.length >= 1,
				`expected plugin diagnostic for ${item.name}`,
			);

			const goodRes = runBiomeWithPlugins(
				dir,
				`good-${item.name}.ts`,
				item.good,
			);
			assert.equal(
				goodRes.status,
				0,
				`expected good ${item.name} to pass, got: ${goodRes.pluginMessages.join(", ")}`,
			);
			assert.deepEqual(goodRes.pluginMessages, []);
		}
	});
});

test("google-style-check enforces comment, AST, and baseline rules while honoring Google exceptions", () => {
	assert.deepEqual(
		checkSnippetRules(
			[
				"// @ts-nocheck",
				"// @ts-expect-error in prod",
				"/* multi-line",
				" * non-JSDoc",
				" */",
				"/**",
				" * @param {string} name",
				" */",
				"export function greet(name: string): string {",
				"\treturn name;",
				"}",
			].join("\n"),
			"prod.ts",
		),
		{
			"jsdoc-type-tag": 1,
			"multiline-block-comment": 1,
			"ts-expect-error-in-prod": 1,
			"ts-nocheck": 1,
		},
	);

	assert.deepEqual(
		checkSnippetRules(
			[
				"// @ts-expect-error allowed in tests",
				"/** @param name Display name. */",
				"export function greet(name: string): string {",
				"\treturn name;",
				"}",
			].join("\n"),
			"prod.test.ts",
		),
		{},
	);

	assert.deepEqual(
		checkSnippetRules(
			[
				"export type MaybeName = string | null;",
				"export type OptCount = number | undefined;",
				"export type MaybeFn = ((key: string) => string) | undefined;",
				"export type Lookup = (key: string) => string | undefined;",
				"export type GenericLookup = <T>(key: T) => T | null;",
				"export interface RecordRow {",
				"\treadonly name: string | null;",
				"}",
			].join("\n"),
		),
		{
			"nullable-type-alias": 3,
		},
	);

	assert.deepEqual(
		checkSnippetRules(
			[
				"export type A = Array<string>;",
				"export type B = ReadonlyArray<Foo.Bar>;",
				"export type C = (string | number)[];",
				"export type D = { readonly id: string }[];",
				"export type E = Record<string, unknown>[];",
				"export type F = [string, number][];",
				'export type G = Foo["bar"][];',
				"export type H = Array<string[]>;",
				"export type I = ReadonlyArray<Foo.Bar[]>;",
				"export type J = Array<string[][]>;",
				"export type K = Array<(string | number)[]>;",
				"export type Ok1 = string[];",
				"export type Ok2 = readonly number[];",
				"export type Ok3 = string[][];",
				"export type Ok4 = Foo.Bar[][][];",
				"export type Ok5 = Array<string | number>;",
				"export type Ok6 = Array<{ readonly id: string }>;",
				"export type Ok7 = ReadonlyArray<Record<string, unknown>>;",
				"export type Ok8 = Array<readonly string[]>;",
				"export type Ok9 = ReadonlyArray<readonly number[]>;",
			].join("\n"),
		),
		{
			"array-simple": 11,
		},
	);

	assert.deepEqual(
		checkSnippetRules(
			[
				"export function control(ready: boolean, items: string[]): void {",
				"\tif (ready) return;",
				"\tif (ready)",
				"\t\treturn;",
				"\tif (ready) work();",
				"\telse work();",
				"\tfor (const item of items) work(item);",
				"\twhile (ready) work();",
				"\tdo {",
				"\t\twork();",
				"\t} while (ready);",
				"\ttry {",
				"\t\twork();",
				"\t} catch {}",
				"\ttry {",
				"\t\twork();",
				"\t} catch {",
				"\t\t// Expected error when optional file is absent.",
				"\t}",
				"}",
			].join("\n"),
		),
		{
			"empty-catch": 1,
			"multiline-unbraced": 5,
		},
	);
});

test("Biome AST parsing eliminates regex, TSX generic, property-keyword, and emoji-column false positives", () => {
	assert.deepEqual(
		checkSnippetRules(
			[
				"export interface Config {",
				"\treadonly else: string;",
				"\treadonly do?: boolean;",
				"\treadonly for: number;",
				"\treadonly class: { readonly _id: string };",
				"\tparseFloat(value: string): number;",
				"\tparseInt(value: string, radix: number): number;",
				"\tif(cond: boolean): void;",
				"}",
				"export const options = {",
				'\telse: "ok",',
				"\tdo: true,",
				"\twhile: 1,",
				'\tclass: { _id: "x" },',
				"\tparseFloat(value: string) { return Number(value); },",
				"\tparseInt(value: string): number { return Number(value); },",
				"\tcatch() {},",
				"};",
				"export function blockRegex(ready: boolean, text: string): boolean {",
				"\tif (ready) {}",
				"\t/parseFloat(raw)/.test(text);",
				"\treturn /\\/\\* not a comment \\*\\/|\\/\\/ @ts-nocheck/.test(text);",
				"}",
				'export const msg = "export let x = parseInt(a, 10); // @ts-nocheck";',
				`export const tpl = \`prefix /* not\ncomment */ // @ts-nocheck \${1}\`;`,
				"export const tplPlain = `plain /* not\ncomment */ // @ts-nocheck`;",
				"export type DocTpl = `/* not a\ncomment */`;",
				`export type DirectiveTpl = \`prefix // @ts-nocheck \${string} /* also\nnot a comment */\`;`,
				`export type CrossHoleTpl = \`/* start\n\${string}\nend */\`;`,
				'export type StrType = "/* not a comment */ // @ts-nocheck";',
				'export interface HeaderMap { readonly "// @ts-nocheck": string; }',
				'export const flag = "🔥中文" + "https://example.com/path";',
				"export function Banner(): unknown {",
				"\treturn <p>Don't call parseInt(x, 10) or /* block\ncomment */ here</p>;",
				"}",
			].join("\n"),
			"edge.tsx",
		),
		{},
	);

	assert.deepEqual(
		checkSnippetRules(
			[
				"export function genericCase(raw: string): number {",
				"\tconst identity = <T,>(x: T): T => x;",
				"\tconst constrained = <Open extends { readonly id: string }>(v: Open): string => v.id;",
				'\tconst view = <Select<string> value="ok" />;',
				'\tconst nested = <Select<Map<string, (x: number) => void>> value="ok" />;',
				"\tvoid identity;",
				"\tvoid constrained;",
				"\tvoid view;",
				"\tvoid nested;",
				"\treturn parseFloat(raw);",
				"}",
				'export const emojiUrl = "🔥" + "https://example.com"; // @ts-nocheck',
				`export type InterpComment = \`a \${/* real\nmultiline */ string} b\`;`,
				"export let mutable = 1;",
			].join("\n"),
			"generic.tsx",
		),
		{
			"biome/useConsistentFunctionStyle": 2,
			"export-let": 1,
			"multiline-block-comment": 1,
			"parse-float": 1,
			"ts-nocheck": 1,
		},
	);
});

test("CLI --staged checks git index snapshots rather than working-tree files", () => {
	withTempDir("pupa-google-staged-", (dir) => {
		execFileSync("git", ["init", "-q"], { cwd: dir });
		mkdirSync(join(dir, "lint"), { recursive: true });
		mkdirSync(join(dir, "scripts"), { recursive: true });
		cpSync(join(repoRoot, "lint"), join(dir, "lint"), { recursive: true });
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

		const mtsPath = join(dir, "module.mts");
		writeFileSync(mtsPath, "export let badMts = 1;\n", "utf8");
		execFileSync("git", ["add", "module.mts"], { cwd: dir });
		const stagedMts = runGoogleStyleCheck(["--staged"], dir);
		assert.equal(stagedMts.exitCode, 1);
		assert.match(stagedMts.output, /export-let/);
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

test("CLI --files and partial --shrink-baseline preserve unchecked baseline entries", () => {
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
