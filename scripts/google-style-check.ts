import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type RuleEnforcementMode = "enforce" | "baseline";

export type RuleSource = "biome-strict" | "biome-plugin" | "comment-scanner";

export interface GoogleStyleRule {
	readonly id: string;
	readonly section: string;
	readonly summary: string;
	readonly source: RuleSource;
	readonly mode: RuleEnforcementMode;
	readonly biomeCategory?: string;
}

export interface StyleViolation {
	readonly ruleId: string;
	readonly file: string;
	readonly line: number;
	readonly detail: string;
}

export type BaselineData = Record<string, Record<string, number>>;

export interface EvaluateOptions {
	readonly checkStale?: boolean;
	readonly checkedFiles?: ReadonlySet<string>;
}

export interface BaselineEvaluation {
	readonly failures: readonly string[];
	readonly staleEntries: readonly string[];
	readonly totalViolations: number;
	readonly countsByRuleAndFile: BaselineData;
}

export interface ShrinkResult {
	readonly next: BaselineData;
	readonly removedFiles: number;
	readonly loweredEntries: number;
	readonly removedEntries: number;
}

export interface TextPosition {
	readonly line: number;
	readonly column: number;
}

export interface TextSpan {
	readonly start: TextPosition;
	readonly end: TextPosition;
}

export const GOOGLE_TS_RULES: readonly GoogleStyleRule[] = [
	{
		id: "export-let",
		section: "tsguide.html#mutable-exports",
		summary: "Do not export mutable `let` bindings.",
		source: "biome-plugin",
		mode: "enforce",
	},
	{
		id: "export-destructuring",
		section: "tsguide.html#array-destructuring",
		summary: "Do not use destructuring directly on `export` declarations.",
		source: "biome-plugin",
		mode: "enforce",
	},
	{
		id: "decimal-parse-int",
		section: "tsguide.html#coercing-to-numbers",
		summary: "Use `Number()` instead of decimal `parseInt()`.",
		source: "biome-plugin",
		mode: "enforce",
	},
	{
		id: "parse-float",
		section: "tsguide.html#coercing-to-numbers",
		summary: "Use `Number()` instead of `parseFloat()`.",
		source: "biome-plugin",
		mode: "enforce",
	},
	{
		id: "ts-nocheck",
		section: "tsguide.html#ts-ignore",
		summary: "Do not use `@ts-nocheck`.",
		source: "comment-scanner",
		mode: "enforce",
	},
	{
		id: "ts-expect-error-in-prod",
		section: "tsguide.html#ts-ignore",
		summary: "Do not use `@ts-expect-error` outside test files.",
		source: "comment-scanner",
		mode: "enforce",
	},
	{
		id: "multiline-block-comment",
		section: "tsguide.html#multi-line-comments",
		summary:
			"Use multiple `//` lines instead of multi-line `/* ... */` comments.",
		source: "comment-scanner",
		mode: "enforce",
	},
	{
		id: "jsdoc-type-tag",
		section: "tsguide.html#jsdoc-type-annotations",
		summary: "Do not write redundant `{Type}` annotations in JSDoc comments.",
		source: "comment-scanner",
		mode: "enforce",
	},
	{
		id: "i-prefix-interface",
		section: "tsguide.html#naming-style",
		summary: "Do not prefix interface names with `I`.",
		source: "biome-plugin",
		mode: "enforce",
	},
	{
		id: "trailing-underscore",
		section: "tsguide.html#underscore-prefixsuffix",
		summary: "Do not use trailing underscores in declared identifiers.",
		source: "biome-plugin",
		mode: "enforce",
	},
	{
		id: "leading-underscore-member",
		section: "tsguide.html#naming-style",
		summary: "Do not prefix class properties or methods with `_`.",
		source: "biome-plugin",
		mode: "enforce",
	},
	{
		id: "nullable-type-alias",
		section: "tsguide.html#nullableundefined-type-aliases",
		summary:
			"Do not create type aliases that include `| null` or `| undefined`.",
		source: "biome-plugin",
		mode: "baseline",
	},
	{
		id: "array-simple",
		section: "tsguide.html#arrayt-type",
		summary: "Use `T[]` for simple types and `Array<T>` for complex types.",
		source: "biome-plugin",
		mode: "baseline",
	},
	{
		id: "empty-catch",
		section: "tsguide.html#empty-catch-blocks",
		summary: "Add an explanatory comment to empty `catch` blocks.",
		source: "biome-plugin",
		mode: "baseline",
	},
	{
		id: "multiline-unbraced",
		section: "tsguide.html#control-flow-statements-and-blocks",
		summary:
			"Always brace `for`/`while`/`do`/`else` and multi-line `if` statements.",
		source: "biome-plugin",
		mode: "baseline",
	},
	{
		id: "biome/useConsistentTypeDefinitions",
		section: "tsguide.html#prefer-interfaces-over-type-literal-aliases",
		summary: "Prefer `interface` over object literal `type` aliases.",
		source: "biome-strict",
		mode: "baseline",
		biomeCategory: "lint/style/useConsistentTypeDefinitions",
	},
	{
		id: "biome/useConsistentFunctionStyle",
		section: "tsguide.html#prefer-function-declarations-for-named-functions",
		summary: "Use `function` declarations for named functions.",
		source: "biome-strict",
		mode: "baseline",
		biomeCategory: "lint/nursery/useConsistentFunctionStyle",
	},
	{
		id: "biome/useNamingConvention",
		section: "tsguide.html#naming",
		summary: "Follow Google TypeScript strict naming conventions.",
		source: "biome-strict",
		mode: "baseline",
		biomeCategory: "lint/style/useNamingConvention",
	},
];

const RULES_BY_ID: ReadonlyMap<string, GoogleStyleRule> = new Map(
	GOOGLE_TS_RULES.map((rule) => [rule.id, rule]),
);

const BIOME_CATEGORY_TO_RULE_ID: ReadonlyMap<string, string> = new Map(
	GOOGLE_TS_RULES.flatMap((rule) =>
		rule.biomeCategory !== undefined ? [[rule.biomeCategory, rule.id]] : [],
	),
);

const PLUGIN_MESSAGE_TO_RULE_ID: ReadonlyMap<string, string> = new Map([
	[
		"Google TS Style Guide: Do not export mutable `let` bindings.",
		"export-let",
	],
	[
		"Google TS Style Guide: Do not use destructuring directly on `export` declarations.",
		"export-destructuring",
	],
	[
		"Google TS Style Guide: Use `Number()` instead of `parseFloat()`.",
		"parse-float",
	],
	[
		"Google TS Style Guide: Use `Number()` instead of `parseInt()` without a non-decimal radix.",
		"decimal-parse-int",
	],
	[
		"Google TS Style Guide: Use `Number()` instead of base-10 `parseInt(..., 10)`.",
		"decimal-parse-int",
	],
	[
		"Google TS Style Guide: Do not prefix interface names with `I`.",
		"i-prefix-interface",
	],
	[
		"Google TS Style Guide: Do not prefix class members with `_`; use TypeScript `private` visibility.",
		"leading-underscore-member",
	],
	[
		"Google TS Style Guide: Do not use trailing underscores in declared identifiers.",
		"trailing-underscore",
	],
	["rule:nullable-type-alias", "nullable-type-alias"],
	["rule:array-simple", "array-simple"],
	["rule:multiline-unbraced", "multiline-unbraced"],
]);

const OPAQUE_LITERAL_MARKER = "meta:opaque-literal";
const EMPTY_CATCH_MARKER = "rule:empty-catch-candidate";
const UNBRACED_IF_MARKER = "rule:unbraced-if-maybe-singleline";

interface BiomeDiagnosticLocation {
	readonly path?: string;
	readonly start?: { readonly line?: number; readonly column?: number };
	readonly end?: { readonly line?: number; readonly column?: number };
}

interface BiomeDiagnostic {
	readonly category?: string;
	readonly message?: string;
	readonly location?: BiomeDiagnosticLocation;
}

interface BiomeJsonReport {
	readonly diagnostics?: readonly BiomeDiagnostic[];
}

interface BiomeStrictPassResult {
	readonly violations: StyleViolation[];
	readonly opaqueSpansByFile: Map<string, TextSpan[]>;
}

function isTestFilePath(filePath: string): boolean {
	return /\.(?:test|spec)\.[cm]?tsx?$/.test(filePath);
}

function toTextSpan(
	location: BiomeDiagnosticLocation | undefined,
): TextSpan | undefined {
	const startLine = location?.start?.line;
	const startColumn = location?.start?.column;
	const endLine = location?.end?.line;
	const endColumn = location?.end?.column;
	if (
		startLine === undefined ||
		startColumn === undefined ||
		endLine === undefined ||
		endColumn === undefined
	) {
		return undefined;
	}
	return {
		start: { line: startLine, column: startColumn },
		end: { line: endLine, column: endColumn },
	};
}

export function sliceCodePointSpan(source: string, span: TextSpan): string {
	const lines = source.split("\n");
	const startLineIdx = span.start.line - 1;
	const endLineIdx = span.end.line - 1;
	if (startLineIdx < 0 || endLineIdx >= lines.length) {
		return "";
	}
	if (startLineIdx === endLineIdx) {
		const cps = Array.from(lines[startLineIdx] ?? "");
		return cps.slice(span.start.column - 1, span.end.column - 1).join("");
	}
	const parts: string[] = [];
	for (let idx = startLineIdx; idx <= endLineIdx; idx += 1) {
		const cps = Array.from(lines[idx] ?? "");
		if (idx === startLineIdx) {
			parts.push(cps.slice(span.start.column - 1).join(""));
		} else if (idx === endLineIdx) {
			parts.push(cps.slice(0, span.end.column - 1).join(""));
		} else {
			parts.push(lines[idx] ?? "");
		}
	}
	return parts.join("\n");
}

export function maskCodePointSpans(
	source: string,
	spans: readonly TextSpan[],
): string {
	const lines = source.split("\n");
	const codePointLines = lines.map((line) => Array.from(line));
	if (source.startsWith("#!") && codePointLines[0] !== undefined) {
		codePointLines[0] = codePointLines[0].map(() => " ");
	}
	for (const span of spans) {
		const startIdx = Math.max(0, span.start.line - 1);
		const endIdx = Math.min(codePointLines.length - 1, span.end.line - 1);
		for (let lineIdx = startIdx; lineIdx <= endIdx; lineIdx += 1) {
			const chars = codePointLines[lineIdx];
			if (chars === undefined) {
				continue;
			}
			const fromCol =
				lineIdx === startIdx ? Math.max(0, span.start.column - 1) : 0;
			const toCol =
				lineIdx === endIdx
					? Math.min(chars.length, span.end.column - 1)
					: chars.length;
			for (let col = fromCol; col < toCol; col += 1) {
				chars[col] = " ";
			}
		}
	}
	return codePointLines.map((chars) => chars.join("")).join("\n");
}

export function scanCommentsForGoogleStyle(
	source: string,
	filePath: string,
	opaqueSpans: readonly TextSpan[] = [],
): StyleViolation[] {
	const masked = maskCodePointSpans(source, opaqueSpans);
	const isTestFile = isTestFilePath(filePath);
	const violations: StyleViolation[] = [];
	let pos = 0;
	let line = 1;
	const length = masked.length;

	while (pos < length) {
		const ch = masked[pos];
		if (ch === "\n") {
			line += 1;
			pos += 1;
			continue;
		}
		if (ch === "/" && masked[pos + 1] === "/") {
			const startLine = line;
			const startPos = pos;
			pos += 2;
			while (pos < length && masked[pos] !== "\n") {
				pos += 1;
			}
			const body = masked.slice(startPos + 2, pos);
			if (/^\s*\/?\s*@ts-nocheck\b/.test(body)) {
				violations.push({
					ruleId: "ts-nocheck",
					file: filePath,
					line: startLine,
					detail: "Do not use `@ts-nocheck`.",
				});
			}
			if (!isTestFile && /^\s*\/?\s*@ts-expect-error\b/.test(body)) {
				violations.push({
					ruleId: "ts-expect-error-in-prod",
					file: filePath,
					line: startLine,
					detail: "Do not use `@ts-expect-error` outside test files.",
				});
			}
			continue;
		}
		if (ch === "/" && masked[pos + 1] === "*") {
			const startLine = line;
			const startPos = pos;
			pos += 2;
			while (pos < length) {
				if (masked[pos] === "*" && masked[pos + 1] === "/") {
					pos += 2;
					break;
				}
				if (masked[pos] === "\n") {
					line += 1;
				}
				pos += 1;
			}
			const text = masked.slice(startPos, pos);
			const isJsdoc = text.startsWith("/**") && text.length > 4;
			const inner = text.slice(2, text.endsWith("*/") ? -2 : undefined);
			if (/(?:^|\n)\s*\*?\s*@ts-nocheck\b/.test(inner)) {
				violations.push({
					ruleId: "ts-nocheck",
					file: filePath,
					line: startLine,
					detail: "Do not use `@ts-nocheck`.",
				});
			}
			if (!isTestFile && /(?:^|\n)\s*\*?\s*@ts-expect-error\b/.test(inner)) {
				violations.push({
					ruleId: "ts-expect-error-in-prod",
					file: filePath,
					line: startLine,
					detail: "Do not use `@ts-expect-error` outside test files.",
				});
			}
			if (!isJsdoc && text.includes("\n")) {
				violations.push({
					ruleId: "multiline-block-comment",
					file: filePath,
					line: startLine,
					detail:
						"Multi-line non-JSDoc `/* ... */` comment; use multiple `//` lines.",
				});
			}
			if (
				isJsdoc &&
				/(?:^|\n)\s*\*?\s*@(?:param|return|returns|type)\s*\{/.test(inner)
			) {
				violations.push({
					ruleId: "jsdoc-type-tag",
					file: filePath,
					line: startLine,
					detail: "JSDoc comment contains redundant `{Type}` annotation.",
				});
			}
			continue;
		}
		pos += 1;
	}

	return violations;
}

function normalizeRepoPath(rawPath: string, repoRoot: string): string {
	const abs = isAbsolute(rawPath) ? rawPath : resolve(repoRoot, rawPath);
	const rel = relative(repoRoot, abs);
	if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) {
		return rel.replaceAll("\\", "/");
	}
	return rawPath.replaceAll("\\", "/");
}

function findBiomeBinary(repoRoot: string): string {
	const localBin = join(repoRoot, "node_modules", ".bin", "biome");
	if (existsSync(localBin)) {
		return localBin;
	}
	return "biome";
}

function runBiomeStrictPass(
	files: readonly string[],
	sourceByFile: ReadonlyMap<string, string>,
	repoRoot: string,
	configPath: string,
	pathBase = repoRoot,
): BiomeStrictPassResult {
	const violations: StyleViolation[] = [];
	const opaqueSpansByFile = new Map<string, TextSpan[]>();
	if (files.length === 0) {
		return { violations, opaqueSpansByFile };
	}

	const biomeBin = findBiomeBinary(repoRoot);
	const chunkSize = 250;

	for (let offset = 0; offset < files.length; offset += chunkSize) {
		const chunk = files.slice(offset, offset + chunkSize);
		const result = spawnSync(
			biomeBin,
			[
				"lint",
				`--config-path=${configPath}`,
				"--reporter=json",
				"--max-diagnostics=none",
				...chunk,
			],
			{
				cwd: repoRoot,
				encoding: "utf8",
				maxBuffer: 64 * 1024 * 1024,
			},
		);
		if (result.error !== undefined) {
			throw result.error;
		}
		const stdout = result.stdout.trim();
		if (stdout === "") {
			if (result.status !== 0) {
				throw new Error(
					`Biome strict lint failed without JSON output: ${result.stderr.trim()}`,
				);
			}
			continue;
		}
		const report = JSON.parse(stdout) as BiomeJsonReport;
		for (const diag of report.diagnostics ?? []) {
			const category = diag.category;
			if (category === undefined) {
				continue;
			}
			const rawPath = diag.location?.path ?? "";
			const file = normalizeRepoPath(rawPath, pathBase);
			const line = diag.location?.start?.line ?? 1;

			if (category === "plugin") {
				const message = diag.message ?? "";
				const span = toTextSpan(diag.location);
				if (message === OPAQUE_LITERAL_MARKER) {
					if (span !== undefined) {
						let list = opaqueSpansByFile.get(file);
						if (list === undefined) {
							list = [];
							opaqueSpansByFile.set(file, list);
						}
						list.push(span);
					}
					continue;
				}
				if (message === EMPTY_CATCH_MARKER) {
					const src = sourceByFile.get(file) ?? "";
					const bodyText =
						span !== undefined ? sliceCodePointSpan(src, span) : "";
					if (!bodyText.includes("//") && !bodyText.includes("/*")) {
						violations.push({
							ruleId: "empty-catch",
							file,
							line,
							detail:
								"Empty `catch` block must include an explanatory comment.",
						});
					}
					continue;
				}
				if (message === UNBRACED_IF_MARKER) {
					if (span === undefined || span.start.line !== span.end.line) {
						violations.push({
							ruleId: "multiline-unbraced",
							file,
							line,
							detail: "Multi-line `if` statement must use braces `{}`.",
						});
					}
					continue;
				}
				const pluginRuleId = PLUGIN_MESSAGE_TO_RULE_ID.get(message);
				if (pluginRuleId !== undefined) {
					violations.push({
						ruleId: pluginRuleId,
						file,
						line,
						detail: message,
					});
				}
				continue;
			}

			const biomeRuleId = BIOME_CATEGORY_TO_RULE_ID.get(category);
			if (biomeRuleId !== undefined) {
				violations.push({
					ruleId: biomeRuleId,
					file,
					line,
					detail: diag.message ?? category,
				});
			}
		}
	}

	return { violations, opaqueSpansByFile };
}

export function sortBaseline(baseline: BaselineData): BaselineData {
	const sorted: BaselineData = {};
	const ruleIds = Object.keys(baseline).sort();
	for (const ruleId of ruleIds) {
		const fileMap = baseline[ruleId];
		if (fileMap === undefined) {
			continue;
		}
		const files = Object.keys(fileMap)
			.filter((file) => (fileMap[file] ?? 0) > 0)
			.sort();
		if (files.length === 0) {
			continue;
		}
		const sortedFiles: Record<string, number> = {};
		for (const file of files) {
			const count = fileMap[file];
			if (count !== undefined && count > 0) {
				sortedFiles[file] = count;
			}
		}
		sorted[ruleId] = sortedFiles;
	}
	return sorted;
}

export function countViolations(
	violations: readonly StyleViolation[],
): BaselineData {
	const counts: BaselineData = {};
	for (const violation of violations) {
		let perFile = counts[violation.ruleId];
		if (perFile === undefined) {
			perFile = {};
			counts[violation.ruleId] = perFile;
		}
		perFile[violation.file] = (perFile[violation.file] ?? 0) + 1;
	}
	return sortBaseline(counts);
}

export function buildBaseline(
	violations: readonly StyleViolation[],
): BaselineData {
	const baselineOnly = violations.filter((violation) => {
		const rule = RULES_BY_ID.get(violation.ruleId);
		return rule !== undefined && rule.mode === "baseline";
	});
	return countViolations(baselineOnly);
}

export function evaluateAgainstBaseline(
	violations: readonly StyleViolation[],
	baseline: BaselineData,
	options?: EvaluateOptions,
): BaselineEvaluation {
	const checkStale = options?.checkStale ?? true;
	const checkedFiles = options?.checkedFiles;
	const countsByRuleAndFile = countViolations(violations);
	const failures: string[] = [];
	const staleEntries: string[] = [];

	const violationsByRuleFile = new Map<string, StyleViolation[]>();
	for (const violation of violations) {
		const key = `${violation.ruleId}\0${violation.file}`;
		let list = violationsByRuleFile.get(key);
		if (list === undefined) {
			list = [];
			violationsByRuleFile.set(key, list);
		}
		list.push(violation);
	}

	for (const rule of GOOGLE_TS_RULES) {
		const currentFiles = countsByRuleAndFile[rule.id] ?? {};
		const baselineFiles =
			rule.mode === "baseline" ? (baseline[rule.id] ?? {}) : {};

		for (const file of Object.keys(currentFiles).sort()) {
			const actual = currentFiles[file] ?? 0;
			const allowed = rule.mode === "enforce" ? 0 : (baselineFiles[file] ?? 0);
			if (actual > allowed) {
				const examples = (violationsByRuleFile.get(`${rule.id}\0${file}`) ?? [])
					.slice(0, 3)
					.map((v) => `L${v.line}`)
					.join(", ");
				const reason =
					rule.mode === "enforce"
						? `${actual} violation(s) (enforce rule, limit 0)`
						: allowed === 0
							? `${actual} violation(s) in file not in baseline (limit 0)`
							: `${actual} violation(s) exceeds baseline ${allowed}`;
				failures.push(
					`${rule.id} in ${file}: ${reason} [${examples}] (${rule.section})`,
				);
			}
		}

		if (rule.mode === "baseline") {
			for (const file of Object.keys(baselineFiles).sort()) {
				if (checkedFiles !== undefined && !checkedFiles.has(file)) {
					continue;
				}
				const allowed = baselineFiles[file] ?? 0;
				const actual = currentFiles[file] ?? 0;
				if (actual < allowed) {
					staleEntries.push(
						`${rule.id} in ${file}: baseline ${allowed} can shrink to ${actual}`,
					);
				}
			}
		}
	}

	if (checkStale && staleEntries.length > 0) {
		for (const entry of staleEntries) {
			failures.push(
				`stale baseline: ${entry} (run \`pnpm lint:google:shrink\`)`,
			);
		}
	}

	return {
		failures,
		staleEntries,
		totalViolations: violations.length,
		countsByRuleAndFile,
	};
}

export function shrinkBaseline(
	baseline: BaselineData,
	currentCounts: BaselineData,
	existingFiles: ReadonlySet<string>,
	checkedFiles?: ReadonlySet<string>,
): ShrinkResult {
	const next: BaselineData = {};
	const removedFilesSet = new Set<string>();
	let loweredEntries = 0;
	let removedEntries = 0;

	for (const ruleId of Object.keys(baseline).sort()) {
		const rule = RULES_BY_ID.get(ruleId);
		if (rule === undefined || rule.mode !== "baseline") {
			continue;
		}
		const baselineFiles = baseline[ruleId];
		if (baselineFiles === undefined) {
			continue;
		}
		const currentFiles = currentCounts[ruleId] ?? {};
		const nextFiles: Record<string, number> = {};

		for (const file of Object.keys(baselineFiles).sort()) {
			const prevCount = baselineFiles[file] ?? 0;
			if (!existingFiles.has(file)) {
				removedFilesSet.add(file);
				removedEntries += 1;
				continue;
			}
			if (checkedFiles !== undefined && !checkedFiles.has(file)) {
				nextFiles[file] = prevCount;
				continue;
			}
			const actual = currentFiles[file] ?? 0;
			const updated = Math.min(prevCount, actual);
			if (updated <= 0) {
				removedEntries += 1;
				continue;
			}
			if (updated < prevCount) {
				loweredEntries += 1;
			}
			nextFiles[file] = updated;
		}
		if (Object.keys(nextFiles).length > 0) {
			next[ruleId] = nextFiles;
		}
	}

	return {
		next: sortBaseline(next),
		removedFiles: removedFilesSet.size,
		loweredEntries,
		removedEntries,
	};
}

function writeJsonAtomically(filePath: string, data: BaselineData): void {
	const tmpPath = `${filePath}.tmp.${process.pid}`;
	const content = `${JSON.stringify(data, null, "\t")}\n`;
	writeFileSync(tmpPath, content, "utf8");
	renameSync(tmpPath, filePath);
}

function readBaselineFile(filePath: string): BaselineData {
	if (!existsSync(filePath)) {
		return {};
	}
	const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new Error(`Invalid baseline JSON in ${filePath}`);
	}
	return raw as BaselineData;
}

function listTrackedTsFiles(repoRoot: string): string[] {
	const output = execFileSync(
		"git",
		["ls-files", "--cached", "-z", "--", "*.ts", "*.tsx", "*.mts", "*.cts"],
		{
			cwd: repoRoot,
			encoding: "utf8",
		},
	);
	return output
		.split("\0")
		.filter((line) => line !== "" && existsSync(join(repoRoot, line)))
		.sort();
}

function listStagedTsFiles(repoRoot: string): string[] {
	const output = execFileSync(
		"git",
		[
			"diff",
			"--cached",
			"--name-only",
			"-z",
			"--diff-filter=ACMR",
			"--",
			"*.ts",
			"*.tsx",
			"*.mts",
			"*.cts",
		],
		{
			cwd: repoRoot,
			encoding: "utf8",
		},
	);
	return output
		.split("\0")
		.filter((line) => line !== "")
		.sort();
}

function readStagedFile(repoRoot: string, repoPath: string): string {
	return execFileSync("git", ["show", `:${repoPath}`], {
		cwd: repoRoot,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
}

interface ParsedCliArgs {
	readonly mode: "default" | "staged" | "files";
	readonly initBaseline: boolean;
	readonly shrinkBaseline: boolean;
	readonly noBaseline: boolean;
	readonly json: boolean;
	readonly baselinePath: string;
	readonly explicitFiles: string[];
}

function parseCliArgs(
	argv: readonly string[],
	repoRoot: string,
): ParsedCliArgs {
	let mode: "default" | "staged" | "files" = "default";
	let initBaseline = false;
	let shrink = false;
	let noBaseline = false;
	let json = false;
	let baselinePath = join(repoRoot, "scripts", "google-style-baseline.json");
	const explicitFiles: string[] = [];

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === undefined) {
			continue;
		}
		if (arg === "--staged") {
			mode = "staged";
		} else if (arg === "--init-baseline") {
			initBaseline = true;
		} else if (arg === "--shrink-baseline") {
			shrink = true;
		} else if (arg === "--no-baseline") {
			noBaseline = true;
		} else if (arg === "--json") {
			json = true;
		} else if (arg === "--baseline") {
			const next = argv[i + 1];
			if (next === undefined) {
				throw new Error("Missing path after --baseline");
			}
			baselinePath = resolve(next);
			i += 1;
		} else if (arg === "--files") {
			mode = "files";
			for (let j = i + 1; j < argv.length; j += 1) {
				const candidate = argv[j];
				if (candidate === undefined || candidate.startsWith("--")) {
					break;
				}
				explicitFiles.push(candidate);
				i = j;
			}
		} else {
			throw new Error(`Unknown argument: ${arg}`);
		}
	}

	return {
		mode,
		initBaseline,
		shrinkBaseline: shrink,
		noBaseline,
		json,
		baselinePath,
		explicitFiles,
	};
}

export function runGoogleStyleCheck(
	argv: readonly string[],
	repoRoot: string,
): { readonly exitCode: number; readonly output: string } {
	const args = parseCliArgs(argv, repoRoot);
	const strictConfigPath = join(repoRoot, "lint", "biome-google-strict.json");

	let targetFiles: string[];
	if (args.mode === "staged") {
		targetFiles = listStagedTsFiles(repoRoot);
	} else if (args.mode === "files") {
		targetFiles = args.explicitFiles
			.map((file) => {
				const abs = isAbsolute(file) ? file : resolve(repoRoot, file);
				return existsSync(abs) ? normalizeRepoPath(abs, repoRoot) : "";
			})
			.filter((file) => file !== "" && /\.[cm]?tsx?$/.test(file));
	} else {
		targetFiles = listTrackedTsFiles(repoRoot);
	}

	if (targetFiles.length === 0) {
		return {
			exitCode: 0,
			output: args.json
				? JSON.stringify({ checkedFiles: 0, violations: 0, failures: [] })
				: "google-style-check: 0 TypeScript files to check.",
		};
	}

	const sourceByFile = new Map<string, string>();
	let biomePass: BiomeStrictPassResult;

	if (args.mode === "staged") {
		const snapshotDir = realpathSync(
			mkdtempSync(join(tmpdir(), "pupa-google-staged-")),
		);
		try {
			const snapshotFiles: string[] = [];
			for (const file of targetFiles) {
				const content = readStagedFile(repoRoot, file);
				sourceByFile.set(file, content);
				const snapshotPath = join(snapshotDir, file);
				mkdirSync(dirname(snapshotPath), { recursive: true });
				writeFileSync(snapshotPath, content, "utf8");
				snapshotFiles.push(snapshotPath);
			}
			biomePass = runBiomeStrictPass(
				snapshotFiles,
				sourceByFile,
				repoRoot,
				strictConfigPath,
				snapshotDir,
			);
		} finally {
			rmSync(snapshotDir, { recursive: true, force: true });
		}
	} else {
		const biomeFiles: string[] = [];
		for (const file of targetFiles) {
			const absPath = isAbsolute(file) ? file : join(repoRoot, file);
			sourceByFile.set(file, readFileSync(absPath, "utf8"));
			biomeFiles.push(absPath);
		}
		biomePass = runBiomeStrictPass(
			biomeFiles,
			sourceByFile,
			repoRoot,
			strictConfigPath,
		);
	}

	const commentViolations: StyleViolation[] = [];
	for (const [file, content] of sourceByFile) {
		const opaqueSpans = biomePass.opaqueSpansByFile.get(file) ?? [];
		commentViolations.push(
			...scanCommentsForGoogleStyle(content, file, opaqueSpans),
		);
	}
	const allViolations = [...biomePass.violations, ...commentViolations];

	if (args.initBaseline) {
		const enforceFailures = allViolations.filter(
			(v) => RULES_BY_ID.get(v.ruleId)?.mode === "enforce",
		);
		if (enforceFailures.length > 0) {
			const lines = enforceFailures.map(
				(v) => `${v.ruleId} ${v.file}:${v.line} ${v.detail}`,
			);
			return {
				exitCode: 1,
				output: [
					`google-style-check: cannot initialize baseline while ${enforceFailures.length} enforce-rule violation(s) remain:`,
					...lines,
				].join("\n"),
			};
		}
		const generated = buildBaseline(allViolations);
		writeJsonAtomically(args.baselinePath, generated);
		const ruleSummary = Object.entries(generated)
			.map(([ruleId, files]) => {
				const total = Object.values(files).reduce((sum, n) => sum + n, 0);
				return `  ${ruleId}: ${total} across ${Object.keys(files).length} file(s)`;
			})
			.join("\n");
		return {
			exitCode: 0,
			output: `google-style-check: wrote baseline to ${normalizeRepoPath(args.baselinePath, repoRoot)} (${targetFiles.length} files scanned):\n${ruleSummary}`,
		};
	}

	const baseline = args.noBaseline ? {} : readBaselineFile(args.baselinePath);

	if (args.shrinkBaseline) {
		const currentCounts = countViolations(allViolations);
		const existingSet = new Set(targetFiles);
		let checkedSet: Set<string> | undefined;
		if (args.mode !== "default") {
			checkedSet = new Set(targetFiles);
			for (const fileMap of Object.values(baseline)) {
				for (const file of Object.keys(fileMap)) {
					const abs = isAbsolute(file) ? file : join(repoRoot, file);
					if (existsSync(abs)) {
						existingSet.add(file);
					}
				}
			}
		}
		const shrunk = shrinkBaseline(
			baseline,
			currentCounts,
			existingSet,
			checkedSet,
		);
		writeJsonAtomically(args.baselinePath, shrunk.next);
		return {
			exitCode: 0,
			output: `google-style-check: shrunk baseline (${shrunk.loweredEntries} lowered, ${shrunk.removedEntries} removed, ${shrunk.removedFiles} missing file(s) pruned).`,
		};
	}

	const checkStale = !args.noBaseline && args.mode === "default";
	const evaluation = evaluateAgainstBaseline(allViolations, baseline, {
		checkStale,
		checkedFiles: args.mode === "default" ? undefined : new Set(targetFiles),
	});

	if (args.json) {
		return {
			exitCode: evaluation.failures.length > 0 ? 1 : 0,
			output: JSON.stringify(
				{
					checkedFiles: targetFiles.length,
					totalViolations: evaluation.totalViolations,
					failures: evaluation.failures,
					staleEntries: evaluation.staleEntries,
					countsByRuleAndFile: evaluation.countsByRuleAndFile,
				},
				null,
				2,
			),
		};
	}

	const lines: string[] = [];
	if (evaluation.failures.length > 0) {
		lines.push(
			`google-style-check: found ${evaluation.failures.length} Google TypeScript Style Guide failure(s):`,
		);
		for (const failure of evaluation.failures) {
			lines.push(`  - ${failure}`);
		}
		return { exitCode: 1, output: lines.join("\n") };
	}

	lines.push(
		`google-style-check: passed ${targetFiles.length} file(s) (${GOOGLE_TS_RULES.length} rules).`,
	);
	if (args.mode === "staged" && evaluation.staleEntries.length > 0) {
		lines.push(
			`Hint: ${evaluation.staleEntries.length} staged baseline entry/entries improved. Run \`pnpm lint:google:shrink\` to tighten scripts/google-style-baseline.json.`,
		);
	}
	return { exitCode: 0, output: lines.join("\n") };
}

function isMainModule(): boolean {
	const entry = process.argv[1];
	if (entry === undefined) {
		return false;
	}
	return import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (isMainModule()) {
	const scriptDir = dirname(fileURLToPath(import.meta.url));
	const repoRoot = resolve(scriptDir, "..");
	const result = runGoogleStyleCheck(process.argv.slice(2), repoRoot);
	if (result.exitCode !== 0) {
		console.error(result.output);
		process.exit(result.exitCode);
	}
	console.log(result.output);
}
