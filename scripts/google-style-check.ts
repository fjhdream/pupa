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

export type RuleSource = "biome-strict" | "scanner";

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

export const GOOGLE_TS_RULES: readonly GoogleStyleRule[] = [
	{
		id: "export-let",
		section: "tsguide.html#mutable-exports",
		summary: "Do not export mutable `let` bindings.",
		source: "scanner",
		mode: "enforce",
	},
	{
		id: "export-destructuring",
		section: "tsguide.html#array-destructuring",
		summary: "Do not use destructuring directly on `export` declarations.",
		source: "scanner",
		mode: "enforce",
	},
	{
		id: "decimal-parse-int",
		section: "tsguide.html#coercing-to-numbers",
		summary: "Use `Number()` instead of decimal `parseInt()`.",
		source: "scanner",
		mode: "enforce",
	},
	{
		id: "ts-nocheck",
		section: "tsguide.html#ts-ignore",
		summary: "Do not use `@ts-nocheck`.",
		source: "scanner",
		mode: "enforce",
	},
	{
		id: "ts-expect-error-in-prod",
		section: "tsguide.html#ts-ignore",
		summary: "Do not use `@ts-expect-error` outside test files.",
		source: "scanner",
		mode: "enforce",
	},
	{
		id: "multiline-block-comment",
		section: "tsguide.html#multi-line-comments",
		summary:
			"Use multiple `//` lines instead of multi-line `/* ... */` comments.",
		source: "scanner",
		mode: "enforce",
	},
	{
		id: "jsdoc-type-tag",
		section: "tsguide.html#jsdoc-type-annotations",
		summary: "Do not write redundant `{Type}` annotations in JSDoc comments.",
		source: "scanner",
		mode: "enforce",
	},
	{
		id: "i-prefix-interface",
		section: "tsguide.html#naming-style",
		summary: "Do not prefix interface names with `I`.",
		source: "scanner",
		mode: "enforce",
	},
	{
		id: "trailing-underscore",
		section: "tsguide.html#underscore-prefixsuffix",
		summary: "Do not use trailing underscores in declared identifiers.",
		source: "scanner",
		mode: "enforce",
	},
	{
		id: "leading-underscore-member",
		section: "tsguide.html#naming-style",
		summary: "Do not prefix class properties or methods with `_`.",
		source: "scanner",
		mode: "enforce",
	},
	{
		id: "parse-float",
		section: "tsguide.html#coercing-to-numbers",
		summary: "Use `Number()` instead of `parseFloat()`.",
		source: "scanner",
		mode: "enforce",
	},
	{
		id: "nullable-type-alias",
		section: "tsguide.html#nullableundefined-type-aliases",
		summary:
			"Do not create type aliases that include `| null` or `| undefined`.",
		source: "scanner",
		mode: "baseline",
	},
	{
		id: "array-simple",
		section: "tsguide.html#arrayt-type",
		summary: "Use `T[]` for simple types and `Array<T>` for complex types.",
		source: "scanner",
		mode: "baseline",
	},
	{
		id: "empty-catch",
		section: "tsguide.html#empty-catch-blocks",
		summary: "Add an explanatory comment to empty `catch` blocks.",
		source: "scanner",
		mode: "baseline",
	},
	{
		id: "multiline-unbraced",
		section: "tsguide.html#control-flow-statements-and-blocks",
		summary:
			"Always brace `for`/`while`/`do`/`else` and multi-line `if` statements.",
		source: "scanner",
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

type TokenKind =
	| "ident"
	| "number"
	| "string"
	| "template"
	| "regex"
	| "punct"
	| "comment"
	| "jsx-text";

interface Token {
	readonly kind: TokenKind;
	readonly value: string;
	readonly startLine: number;
	readonly endLine: number;
}

interface LexerFrame {
	readonly kind: "template-expr" | "jsx-expr" | "jsx-tag" | "jsx-children";
	braceDepth: number;
	angleDepth: number;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
	"return",
	"throw",
	"case",
	"typeof",
	"yield",
	"await",
	"in",
	"of",
	"instanceof",
	"else",
	"do",
	"delete",
	"void",
	"new",
	"export",
	"default",
]);

const REGEX_PRECEDING_PUNCTS = new Set([
	"(",
	"[",
	"{",
	",",
	";",
	":",
	"?",
	"=",
	"+=",
	"-=",
	"*=",
	"/=",
	"%=",
	"**=",
	"<<=",
	">>=",
	">>>=",
	"&=",
	"|=",
	"^=",
	"&&=",
	"||=",
	"??=",
	"==",
	"!=",
	"===",
	"!==",
	"<",
	"<=",
	">",
	">=",
	"+",
	"-",
	"*",
	"/",
	"%",
	"**",
	"&&",
	"||",
	"??",
	"&",
	"|",
	"^",
	"!",
	"~",
	"=>",
	"...",
]);

const JSX_PRECEDING_KEYWORDS = new Set([
	"return",
	"case",
	"yield",
	"await",
	"default",
	"else",
	"throw",
]);

const JSX_PRECEDING_PUNCTS = new Set([
	"(",
	"[",
	"{",
	",",
	";",
	":",
	"?",
	"=",
	"=>",
	"&&",
	"||",
	"??",
	"!",
]);

const CONTROL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);

const MULTI_CHAR_PUNCTS = [
	">>>=",
	"===",
	"!==",
	">>>",
	"<<=",
	">>=",
	"**=",
	"&&=",
	"||=",
	"??=",
	"...",
	"=>",
	"==",
	"!=",
	"<=",
	">=",
	"&&",
	"||",
	"??",
	"++",
	"--",
	"+=",
	"-=",
	"*=",
	"/=",
	"%=",
	"&=",
	"|=",
	"^=",
	"<<",
	">>",
	"**",
	"?.",
];

const SIMPLE_TYPE_DISALLOWED_KEYWORDS = new Set([
	"keyof",
	"typeof",
	"readonly",
	"infer",
	"unique",
	"extends",
	"new",
	"function",
	"import",
	"asserts",
]);

const CLASS_MODIFIERS = new Set([
	"public",
	"private",
	"protected",
	"readonly",
	"static",
	"override",
	"abstract",
	"declare",
	"async",
	"accessor",
	"get",
	"set",
]);

const DECLARATION_PREFIX_KEYWORDS = new Set([
	"function",
	"get",
	"set",
	"class",
	"interface",
	"type",
	"import",
	"export",
]);

const NON_TYPE_BLOCK_PREFIXES = new Set([
	"if",
	"else",
	"for",
	"while",
	"do",
	"try",
	"catch",
	"finally",
	"switch",
	"class",
	"interface",
	"namespace",
	"function",
	"enum",
]);

const TYPE_CONTINUATION_NEXT = new Set([
	"|",
	"&",
	"?",
	":",
	"extends",
	"is",
	"in",
	"[",
	".",
	"<",
	"=>",
]);

const TYPE_CONTINUATION_PREV = new Set([
	"|",
	"&",
	"=",
	"?",
	":",
	"extends",
	"keyof",
	"typeof",
	"readonly",
	"infer",
	"unique",
]);

const STATEMENT_START_KEYWORDS = new Set([
	"export",
	"import",
	"const",
	"let",
	"var",
	"function",
	"class",
	"interface",
	"type",
	"if",
	"for",
	"while",
	"do",
	"switch",
	"try",
	"return",
	"throw",
	"break",
	"continue",
	"declare",
	"async",
	"abstract",
]);

function isIdentStart(ch: string): boolean {
	const code = ch.charCodeAt(0);
	return (
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		code === 95 ||
		code === 36 ||
		code > 127
	);
}

function isIdentPart(ch: string): boolean {
	const code = ch.charCodeAt(0);
	return isIdentStart(ch) || (code >= 48 && code <= 57);
}

function isDigit(ch: string): boolean {
	const code = ch.charCodeAt(0);
	return code >= 48 && code <= 57;
}

function canPrecedeRegex(
	lastCode: Token | undefined,
	lastClosedControlParen: boolean,
): boolean {
	if (lastCode === undefined) {
		return true;
	}
	if (lastCode.kind === "punct") {
		if (lastCode.value === ")") {
			return lastClosedControlParen;
		}
		return REGEX_PRECEDING_PUNCTS.has(lastCode.value);
	}
	if (lastCode.kind === "ident") {
		return REGEX_PRECEDING_KEYWORDS.has(lastCode.value);
	}
	return false;
}

function skipSpaces(source: string, start: number): number {
	let pos = start;
	while (pos < source.length) {
		const ch = source[pos];
		if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
			pos += 1;
			continue;
		}
		break;
	}
	return pos;
}

function readIdentEnd(source: string, start: number): number {
	const first = source[start];
	if (first === undefined || !isIdentStart(first)) {
		return start;
	}
	let pos = start + 1;
	while (pos < source.length && isIdentPart(source[pos] ?? "")) {
		pos += 1;
	}
	return pos;
}

function hasArrowAfterParen(source: string, openParenPos: number): boolean {
	let parenDepth = 0;
	let pos = openParenPos;
	while (pos < source.length) {
		const ch = source[pos];
		if (ch === "(") {
			parenDepth += 1;
		} else if (ch === ")") {
			parenDepth -= 1;
			if (parenDepth === 0) {
				pos += 1;
				break;
			}
		} else if (ch === '"' || ch === "'" || ch === "`") {
			const quote = ch;
			pos += 1;
			while (pos < source.length) {
				const cur = source[pos];
				if (cur === "\\") {
					pos += 2;
					continue;
				}
				pos += 1;
				if (cur === quote) {
					break;
				}
			}
			continue;
		}
		pos += 1;
	}
	if (parenDepth !== 0) {
		return false;
	}
	pos = skipSpaces(source, pos);
	if (source.startsWith("=>", pos)) {
		return true;
	}
	if (source[pos] !== ":") {
		return false;
	}
	let depth = 0;
	let angleDepth = 0;
	pos += 1;
	while (pos < source.length) {
		const ch = source[pos];
		if (ch === "(" || ch === "[" || ch === "{") {
			depth += 1;
		} else if (ch === ")" || ch === "]" || ch === "}") {
			if (depth === 0) {
				return false;
			}
			depth -= 1;
		} else if (ch === "<" && depth === 0) {
			angleDepth += 1;
		} else if (ch === ">" && depth === 0 && angleDepth > 0) {
			angleDepth -= 1;
		} else if (depth === 0 && angleDepth === 0) {
			if (source.startsWith("=>", pos)) {
				return true;
			}
			if (ch === ";") {
				return false;
			}
		}
		pos += 1;
	}
	return false;
}

function looksLikeTsGenericParamList(
	source: string,
	openAnglePos: number,
	lastCode: Token | undefined,
): boolean {
	let pos = skipSpaces(source, openAnglePos + 1);
	let hasConstModifier = false;
	const firstWordEnd = readIdentEnd(source, pos);
	if (firstWordEnd === pos) {
		return false;
	}
	const firstWord = source.slice(pos, firstWordEnd);
	if (firstWord === "const") {
		const afterConst = skipSpaces(source, firstWordEnd);
		const identEnd = readIdentEnd(source, afterConst);
		if (afterConst > firstWordEnd && identEnd > afterConst) {
			hasConstModifier = true;
			pos = identEnd;
		} else {
			pos = firstWordEnd;
		}
	} else {
		pos = firstWordEnd;
	}

	pos = skipSpaces(source, pos);
	const afterFirst = source[pos];
	if (afterFirst === "," || afterFirst === "=") {
		return true;
	}
	if (afterFirst === ">") {
		if (hasConstModifier) {
			return true;
		}
		const afterClose = skipSpaces(source, pos + 1);
		return (
			source[afterClose] === "(" &&
			lastCode?.kind === "punct" &&
			hasArrowAfterParen(source, afterClose)
		);
	}
	const secondWordEnd = readIdentEnd(source, pos);
	if (source.slice(pos, secondWordEnd) === "extends") {
		const afterExtends = skipSpaces(source, secondWordEnd);
		const ch = source[afterExtends];
		if (
			afterExtends > secondWordEnd &&
			ch !== undefined &&
			ch !== "=" &&
			ch !== ">" &&
			ch !== "/"
		) {
			return true;
		}
	}
	return false;
}

function canStartJsx(
	source: string,
	pos: number,
	lastCode: Token | undefined,
	isTsx: boolean,
): boolean {
	if (!isTsx) {
		return false;
	}
	const next = source[pos + 1];
	if (next === undefined) {
		return false;
	}
	const looksLikeFragment = next === ">";
	const looksLikeTag = isIdentStart(next) && next !== "$" && next !== "_";
	if (!looksLikeFragment && !looksLikeTag) {
		return false;
	}
	if (looksLikeTag && looksLikeTsGenericParamList(source, pos, lastCode)) {
		return false;
	}
	if (lastCode === undefined) {
		return true;
	}
	if (lastCode.kind === "punct") {
		return JSX_PRECEDING_PUNCTS.has(lastCode.value);
	}
	if (lastCode.kind === "ident") {
		return JSX_PRECEDING_KEYWORDS.has(lastCode.value);
	}
	return false;
}

function tokenizeSource(source: string, isTsx: boolean): Token[] {
	const tokens: Token[] = [];
	const frames: LexerFrame[] = [];
	const parenIsControl: boolean[] = [];
	let lastCode: Token | undefined;
	let lastClosedControlParen = false;
	let pos = 0;
	let line = 1;
	const length = source.length;

	function currentFrame(): LexerFrame | undefined {
		return frames[frames.length - 1];
	}

	function pushCodeToken(token: Token): void {
		tokens.push(token);
		lastCode = token;
		if (token.kind !== "punct" || token.value !== ")") {
			lastClosedControlParen = false;
		}
	}

	function advanceChar(): string {
		const ch = source[pos] ?? "";
		pos += 1;
		if (ch === "\n") {
			line += 1;
		}
		return ch;
	}

	function consumeTemplateTail(startLine: number): void {
		let text = "";
		while (pos < length) {
			const ch = advanceChar();
			text += ch;
			if (ch === "\\" && pos < length) {
				text += advanceChar();
				continue;
			}
			if (ch === "`") {
				pushCodeToken({
					kind: "template",
					value: text,
					startLine,
					endLine: line,
				});
				return;
			}
			if (ch === "$" && source[pos] === "{") {
				text += advanceChar();
				pushCodeToken({
					kind: "template",
					value: text,
					startLine,
					endLine: line,
				});
				frames.push({ kind: "template-expr", braceDepth: 0, angleDepth: 0 });
				lastCode = {
					kind: "punct",
					value: "{",
					startLine: line,
					endLine: line,
				};
				return;
			}
		}
		pushCodeToken({
			kind: "template",
			value: text,
			startLine,
			endLine: line,
		});
	}

	while (pos < length) {
		const frame = currentFrame();

		if (frame?.kind === "jsx-children") {
			const ch = source[pos];
			if (ch === "{") {
				const startLine = line;
				advanceChar();
				frames.push({ kind: "jsx-expr", braceDepth: 0, angleDepth: 0 });
				pushCodeToken({
					kind: "punct",
					value: "{",
					startLine,
					endLine: startLine,
				});
				continue;
			}
			if (ch === "<") {
				const next = source[pos + 1];
				if (next === "/") {
					const startLine = line;
					advanceChar();
					advanceChar();
					while (pos < length && source[pos] !== ">") {
						advanceChar();
					}
					if (source[pos] === ">") {
						advanceChar();
					}
					frames.pop();
					tokens.push({
						kind: "jsx-text",
						value: "</>",
						startLine,
						endLine: line,
					});
					lastCode = {
						kind: "ident",
						value: "jsx",
						startLine,
						endLine: line,
					};
					continue;
				}
				if (next === ">") {
					const startLine = line;
					advanceChar();
					advanceChar();
					frames.push({ kind: "jsx-children", braceDepth: 0, angleDepth: 0 });
					tokens.push({
						kind: "jsx-text",
						value: "<>",
						startLine,
						endLine: startLine,
					});
					continue;
				}
				if (next !== undefined && isIdentStart(next)) {
					const startLine = line;
					advanceChar();
					frames.push({ kind: "jsx-tag", braceDepth: 0, angleDepth: 0 });
					tokens.push({
						kind: "jsx-text",
						value: "<",
						startLine,
						endLine: startLine,
					});
					continue;
				}
			}
			const startLine = line;
			let text = "";
			while (pos < length && source[pos] !== "{" && source[pos] !== "<") {
				text += advanceChar();
			}
			tokens.push({
				kind: "jsx-text",
				value: text,
				startLine,
				endLine: line,
			});
			continue;
		}

		const ch = source[pos];
		if (ch === undefined) {
			break;
		}

		if (
			ch === " " ||
			ch === "\t" ||
			ch === "\r" ||
			ch === "\n" ||
			ch === "\f" ||
			ch === "\v" ||
			ch === "\uFEFF"
		) {
			advanceChar();
			continue;
		}

		if (pos === 0 && ch === "#" && source[pos + 1] === "!") {
			const startLine = line;
			let comment = "";
			while (pos < length && source[pos] !== "\n") {
				comment += advanceChar();
			}
			tokens.push({
				kind: "comment",
				value: comment,
				startLine,
				endLine: line,
			});
			continue;
		}

		if (ch === "/" && source[pos + 1] === "/") {
			const startLine = line;
			let comment = "";
			while (pos < length && source[pos] !== "\n") {
				comment += advanceChar();
			}
			tokens.push({
				kind: "comment",
				value: comment,
				startLine,
				endLine: line,
			});
			continue;
		}

		if (ch === "/" && source[pos + 1] === "*") {
			const startLine = line;
			let comment = advanceChar() + advanceChar();
			while (pos < length) {
				if (source[pos] === "*" && source[pos + 1] === "/") {
					comment += advanceChar() + advanceChar();
					break;
				}
				comment += advanceChar();
			}
			tokens.push({
				kind: "comment",
				value: comment,
				startLine,
				endLine: line,
			});
			continue;
		}

		if (frame?.kind === "jsx-tag") {
			if (frame.angleDepth > 0) {
				if (ch === "=" && source[pos + 1] === ">") {
					const startLine = line;
					advanceChar();
					advanceChar();
					pushCodeToken({
						kind: "punct",
						value: "=>",
						startLine,
						endLine: startLine,
					});
					continue;
				}
				if (ch === "<") {
					const startLine = line;
					advanceChar();
					frame.angleDepth += 1;
					pushCodeToken({
						kind: "punct",
						value: "<",
						startLine,
						endLine: startLine,
					});
					continue;
				}
				if (ch === ">") {
					const startLine = line;
					advanceChar();
					frame.angleDepth -= 1;
					pushCodeToken({
						kind: "punct",
						value: ">",
						startLine,
						endLine: startLine,
					});
					continue;
				}
			} else {
				if (ch === "<") {
					const startLine = line;
					advanceChar();
					frame.angleDepth = 1;
					pushCodeToken({
						kind: "punct",
						value: "<",
						startLine,
						endLine: startLine,
					});
					continue;
				}
				if (ch === "/" && source[pos + 1] === ">") {
					const startLine = line;
					advanceChar();
					advanceChar();
					frames.pop();
					tokens.push({
						kind: "jsx-text",
						value: "/>",
						startLine,
						endLine: startLine,
					});
					lastCode = {
						kind: "ident",
						value: "jsx",
						startLine,
						endLine: startLine,
					};
					continue;
				}
				if (ch === ">") {
					const startLine = line;
					advanceChar();
					frames.pop();
					frames.push({ kind: "jsx-children", braceDepth: 0, angleDepth: 0 });
					tokens.push({
						kind: "jsx-text",
						value: ">",
						startLine,
						endLine: startLine,
					});
					continue;
				}
				if (ch === "{") {
					const startLine = line;
					advanceChar();
					frames.push({ kind: "jsx-expr", braceDepth: 0, angleDepth: 0 });
					pushCodeToken({
						kind: "punct",
						value: "{",
						startLine,
						endLine: startLine,
					});
					continue;
				}
			}
		}

		if (ch === '"' || ch === "'") {
			const quote = ch;
			const startLine = line;
			let raw = advanceChar();
			while (pos < length) {
				const cur = advanceChar();
				raw += cur;
				if (cur === "\\" && pos < length) {
					raw += advanceChar();
					continue;
				}
				if (cur === quote || cur === "\n") {
					break;
				}
			}
			pushCodeToken({
				kind: "string",
				value: raw,
				startLine,
				endLine: line,
			});
			continue;
		}

		if (ch === "`") {
			const startLine = line;
			advanceChar();
			consumeTemplateTail(startLine);
			continue;
		}

		if (
			ch === "}" &&
			(frame?.kind === "template-expr" || frame?.kind === "jsx-expr")
		) {
			if (frame.braceDepth === 0) {
				const startLine = line;
				advanceChar();
				frames.pop();
				if (frame.kind === "template-expr") {
					consumeTemplateTail(startLine);
				} else {
					pushCodeToken({
						kind: "punct",
						value: "}",
						startLine,
						endLine: startLine,
					});
				}
				continue;
			}
			frame.braceDepth -= 1;
			const startLine = line;
			advanceChar();
			pushCodeToken({
				kind: "punct",
				value: "}",
				startLine,
				endLine: startLine,
			});
			continue;
		}

		if (
			ch === "{" &&
			(frame?.kind === "template-expr" || frame?.kind === "jsx-expr")
		) {
			frame.braceDepth += 1;
			const startLine = line;
			advanceChar();
			pushCodeToken({
				kind: "punct",
				value: "{",
				startLine,
				endLine: startLine,
			});
			continue;
		}

		if (ch === "/" && canPrecedeRegex(lastCode, lastClosedControlParen)) {
			const startPos = pos;
			const startLine = line;
			let raw = advanceChar();
			let inClass = false;
			let closed = false;
			while (pos < length) {
				const cur = source[pos];
				if (cur === undefined || cur === "\n" || cur === "\r") {
					break;
				}
				raw += advanceChar();
				if (cur === "\\" && pos < length && source[pos] !== "\n") {
					raw += advanceChar();
					continue;
				}
				if (cur === "[") {
					inClass = true;
				} else if (cur === "]") {
					inClass = false;
				} else if (cur === "/" && !inClass) {
					closed = true;
					break;
				}
			}
			if (closed) {
				while (pos < length && /[a-zA-Z]/.test(source[pos] ?? "")) {
					raw += advanceChar();
				}
				pushCodeToken({
					kind: "regex",
					value: raw,
					startLine,
					endLine: line,
				});
				continue;
			}
			pos = startPos + 1;
			line = startLine;
			pushCodeToken({
				kind: "punct",
				value: "/",
				startLine,
				endLine: startLine,
			});
			continue;
		}

		if (
			ch === "<" &&
			frame?.kind !== "jsx-tag" &&
			canStartJsx(source, pos, lastCode, isTsx)
		) {
			const startLine = line;
			if (source[pos + 1] === ">") {
				advanceChar();
				advanceChar();
				frames.push({ kind: "jsx-children", braceDepth: 0, angleDepth: 0 });
				tokens.push({
					kind: "jsx-text",
					value: "<>",
					startLine,
					endLine: startLine,
				});
				continue;
			}
			advanceChar();
			frames.push({ kind: "jsx-tag", braceDepth: 0, angleDepth: 0 });
			tokens.push({
				kind: "jsx-text",
				value: "<",
				startLine,
				endLine: startLine,
			});
			continue;
		}

		if (
			isDigit(ch) ||
			(ch === "." &&
				source[pos + 1] !== undefined &&
				isDigit(source[pos + 1] ?? ""))
		) {
			const startLine = line;
			let raw = "";
			while (pos < length) {
				const cur = source[pos] ?? "";
				if (
					isIdentPart(cur) ||
					cur === "." ||
					((cur === "+" || cur === "-") &&
						(raw.endsWith("e") || raw.endsWith("E")))
				) {
					raw += advanceChar();
				} else {
					break;
				}
			}
			pushCodeToken({
				kind: "number",
				value: raw,
				startLine,
				endLine: startLine,
			});
			continue;
		}

		if (isIdentStart(ch)) {
			const startLine = line;
			let raw = "";
			while (pos < length && isIdentPart(source[pos] ?? "")) {
				raw += advanceChar();
			}
			pushCodeToken({
				kind: "ident",
				value: raw,
				startLine,
				endLine: startLine,
			});
			continue;
		}

		const startLine = line;
		let matchedPunct: string | undefined;
		for (const candidate of MULTI_CHAR_PUNCTS) {
			if (source.startsWith(candidate, pos)) {
				matchedPunct = candidate;
				break;
			}
		}
		if (matchedPunct !== undefined) {
			for (let k = 0; k < matchedPunct.length; k += 1) {
				advanceChar();
			}
			pushCodeToken({
				kind: "punct",
				value: matchedPunct,
				startLine,
				endLine: startLine,
			});
			continue;
		}

		const punct = advanceChar();
		if (punct === "(") {
			const prevIsControl =
				lastCode?.kind === "ident" &&
				CONTROL_PAREN_KEYWORDS.has(lastCode.value);
			parenIsControl.push(prevIsControl);
		} else if (punct === ")") {
			lastClosedControlParen = parenIsControl.pop() ?? false;
		}
		pushCodeToken({
			kind: "punct",
			value: punct,
			startLine,
			endLine: startLine,
		});
	}

	return tokens;
}

interface IndexedCodeToken {
	readonly token: Token;
	readonly allIndex: number;
}

function findMatchingClose(
	code: readonly IndexedCodeToken[],
	openIdx: number,
	openPunct: string,
	closePunct: string,
): number {
	let depth = 0;
	for (let i = openIdx; i < code.length; i += 1) {
		const tok = code[i]?.token;
		if (tok === undefined || tok.kind !== "punct") {
			continue;
		}
		if (tok.value === openPunct) {
			depth += 1;
		} else if (tok.value === closePunct) {
			depth -= 1;
			if (depth === 0) {
				return i;
			}
		}
	}
	return -1;
}

function findMatchingOpen(
	code: readonly IndexedCodeToken[],
	closeIdx: number,
	openPunct: string,
	closePunct: string,
): number {
	let depth = 0;
	for (let i = closeIdx; i >= 0; i -= 1) {
		const tok = code[i]?.token;
		if (tok === undefined || tok.kind !== "punct") {
			continue;
		}
		if (tok.value === closePunct) {
			depth += 1;
		} else if (tok.value === openPunct) {
			depth -= 1;
			if (depth === 0) {
				return i;
			}
		}
	}
	return -1;
}

function findMatchingAngleClose(
	code: readonly IndexedCodeToken[],
	openIdx: number,
): number {
	let angleDepth = 0;
	let parenDepth = 0;
	let braceDepth = 0;
	let bracketDepth = 0;
	for (let i = openIdx; i < code.length; i += 1) {
		const tok = code[i]?.token;
		if (tok === undefined || tok.kind !== "punct") {
			continue;
		}
		const val = tok.value;
		if (val === "(") {
			parenDepth += 1;
		} else if (val === ")") {
			parenDepth -= 1;
		} else if (val === "{") {
			braceDepth += 1;
		} else if (val === "}") {
			braceDepth -= 1;
		} else if (val === "[") {
			bracketDepth += 1;
		} else if (val === "]") {
			bracketDepth -= 1;
		} else if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
			if (val === "<") {
				angleDepth += 1;
			} else if (val === ">") {
				angleDepth -= 1;
				if (angleDepth === 0) {
					return i;
				}
			} else if (val === ">>") {
				angleDepth -= 2;
				if (angleDepth <= 0) {
					return i;
				}
			} else if (val === ";") {
				return -1;
			}
		}
	}
	return -1;
}

function findMatchingAngleOpen(
	code: readonly IndexedCodeToken[],
	closeIdx: number,
): number {
	let angleDepth = 0;
	let parenDepth = 0;
	let braceDepth = 0;
	let bracketDepth = 0;
	for (let i = closeIdx; i >= 0; i -= 1) {
		const tok = code[i]?.token;
		if (tok === undefined || tok.kind !== "punct") {
			continue;
		}
		const val = tok.value;
		if (val === ")") {
			parenDepth += 1;
		} else if (val === "(") {
			parenDepth -= 1;
		} else if (val === "}") {
			braceDepth += 1;
		} else if (val === "{") {
			braceDepth -= 1;
		} else if (val === "]") {
			bracketDepth += 1;
		} else if (val === "[") {
			bracketDepth -= 1;
		} else if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
			if (val === ">") {
				angleDepth += 1;
			} else if (val === "<") {
				angleDepth -= 1;
				if (angleDepth === 0) {
					return i;
				}
			} else if (val === ";") {
				return -1;
			}
		}
	}
	return -1;
}

function isPropertyNameContext(
	prev: Token | undefined,
	next: Token | undefined,
): boolean {
	if (prev?.kind === "punct" && (prev.value === "." || prev.value === "?.")) {
		return true;
	}
	if (prev?.kind === "ident" && CLASS_MODIFIERS.has(prev.value)) {
		return true;
	}
	if (
		next?.kind === "punct" &&
		(next.value === ":" ||
			next.value === "?" ||
			next.value === "," ||
			next.value === "}" ||
			next.value === "=")
	) {
		return true;
	}
	return false;
}

function isStatementBoundary(prev: Token | undefined, current: Token): boolean {
	if (prev === undefined) {
		return true;
	}
	if (prev.kind === "punct") {
		if (prev.value === ";" || prev.value === "{" || prev.value === "}") {
			return true;
		}
		if (prev.endLine < current.startLine && prev.value === ")") {
			return true;
		}
		return false;
	}
	if (prev.kind === "ident" && prev.value === "export") {
		return true;
	}
	return prev.endLine < current.startLine;
}

function hasTopLevelColonInParens(
	code: readonly IndexedCodeToken[],
	openParenIdx: number,
	closeParenIdx: number,
): boolean {
	let depth = 0;
	for (let i = openParenIdx + 1; i < closeParenIdx; i += 1) {
		const tok = code[i]?.token;
		if (tok === undefined || tok.kind !== "punct") {
			continue;
		}
		if (tok.value === "(" || tok.value === "[" || tok.value === "{") {
			depth += 1;
		} else if (tok.value === ")" || tok.value === "]" || tok.value === "}") {
			depth -= 1;
		} else if (tok.value === ":" && depth === 0) {
			return true;
		}
	}
	return false;
}

function isGlobalOrNumberCall(
	code: readonly IndexedCodeToken[],
	identIdx: number,
	closeParenIdx: number,
): boolean {
	const prev = code[identIdx - 1]?.token;
	if (prev?.kind === "punct" && (prev.value === "." || prev.value === "?.")) {
		const receiver = code[identIdx - 2]?.token;
		const beforeReceiver = code[identIdx - 3]?.token;
		return (
			receiver?.kind === "ident" &&
			receiver.value === "Number" &&
			!(
				beforeReceiver?.kind === "punct" &&
				(beforeReceiver.value === "." || beforeReceiver.value === "?.")
			)
		);
	}
	if (
		prev?.kind === "ident" &&
		(DECLARATION_PREFIX_KEYWORDS.has(prev.value) ||
			CLASS_MODIFIERS.has(prev.value))
	) {
		return false;
	}
	const afterParen = code[closeParenIdx + 1]?.token;
	if (afterParen?.kind === "punct" && afterParen.value === "{") {
		return false;
	}
	if (afterParen?.kind === "punct" && afterParen.value === ":") {
		if (hasTopLevelColonInParens(code, identIdx + 1, closeParenIdx)) {
			return false;
		}
		const isExprPrecedingColon =
			(prev?.kind === "ident" &&
				(prev.value === "case" ||
					prev.value === "await" ||
					prev.value === "typeof" ||
					prev.value === "void")) ||
			(prev?.kind === "punct" &&
				prev.value !== "{" &&
				prev.value !== "}" &&
				prev.value !== ";" &&
				prev.value !== ",");
		if (!isExprPrecedingColon) {
			return false;
		}
	}
	return true;
}

function splitCallArguments(
	code: readonly IndexedCodeToken[],
	openParenIdx: number,
	closeParenIdx: number,
): Array<Token[]> {
	const args: Array<Token[]> = [];
	let current: Token[] = [];
	let parenDepth = 0;
	let braceDepth = 0;
	let bracketDepth = 0;

	for (let i = openParenIdx + 1; i < closeParenIdx; i += 1) {
		const tok = code[i]?.token;
		if (tok === undefined) {
			continue;
		}
		if (tok.kind === "punct") {
			if (tok.value === "(") {
				parenDepth += 1;
			} else if (tok.value === ")") {
				parenDepth -= 1;
			} else if (tok.value === "{") {
				braceDepth += 1;
			} else if (tok.value === "}") {
				braceDepth -= 1;
			} else if (tok.value === "[") {
				bracketDepth += 1;
			} else if (tok.value === "]") {
				bracketDepth -= 1;
			} else if (
				tok.value === "," &&
				parenDepth === 0 &&
				braceDepth === 0 &&
				bracketDepth === 0
			) {
				args.push(current);
				current = [];
				continue;
			}
		}
		current.push(tok);
	}
	if (current.length > 0 || args.length > 0) {
		args.push(current);
	}
	return args;
}

function isSimpleArrayTypeArg(tokens: readonly Token[]): boolean {
	if (tokens.length === 0) {
		return false;
	}
	for (let i = 0; i < tokens.length; i += 1) {
		const tok = tokens[i];
		if (tok === undefined) {
			return false;
		}
		if (i % 2 === 0) {
			if (
				tok.kind !== "ident" ||
				SIMPLE_TYPE_DISALLOWED_KEYWORDS.has(tok.value)
			) {
				return false;
			}
		} else if (tok.kind !== "punct" || tok.value !== ".") {
			return false;
		}
	}
	return tokens.length % 2 === 1;
}

function isTestFilePath(filePath: string): boolean {
	return /\.(?:test|spec)\.[cm]?tsx?$/.test(filePath);
}

function isTrailingUnderscoreIdent(name: string): boolean {
	return name.length >= 2 && name.endsWith("_") && !/^_+$/.test(name);
}

function skipBindingDefaultValue(
	code: readonly IndexedCodeToken[],
	equalsIdx: number,
	endIdx: number,
): number {
	let depth = 0;
	let i = equalsIdx + 1;
	while (i <= endIdx) {
		const inner = code[i]?.token;
		if (inner === undefined) {
			break;
		}
		if (
			inner.kind === "punct" &&
			(inner.value === "(" || inner.value === "[" || inner.value === "{")
		) {
			depth += 1;
		} else if (
			inner.kind === "punct" &&
			(inner.value === ")" || inner.value === "]" || inner.value === "}")
		) {
			depth -= 1;
		} else if (inner.kind === "punct" && inner.value === "," && depth === 0) {
			break;
		}
		i += 1;
	}
	return i + 1;
}

function skipParameterTail(
	code: readonly IndexedCodeToken[],
	startIdx: number,
	closeParenIdx: number,
): number {
	let depth = 0;
	let angleDepth = 0;
	let i = startIdx;
	while (i < closeParenIdx) {
		const inner = code[i]?.token;
		if (inner === undefined) {
			break;
		}
		if (inner.kind === "punct") {
			if (inner.value === "(" || inner.value === "[" || inner.value === "{") {
				depth += 1;
			} else if (
				inner.value === ")" ||
				inner.value === "]" ||
				inner.value === "}"
			) {
				depth -= 1;
			} else if (inner.value === "<" && depth === 0) {
				angleDepth += 1;
			} else if (inner.value === ">" && depth === 0 && angleDepth > 0) {
				angleDepth -= 1;
			} else if (inner.value === "," && depth === 0 && angleDepth === 0) {
				return i + 1;
			}
		}
		i += 1;
	}
	return i;
}

function scanBindingPatternForTrailingUnderscore(
	code: readonly IndexedCodeToken[],
	startIdx: number,
	endIdx: number,
	file: string,
	violations: StyleViolation[],
): void {
	let i = startIdx;
	while (i <= endIdx) {
		const tok = code[i]?.token;
		if (tok === undefined) {
			break;
		}
		if (tok.kind === "punct" && (tok.value === "{" || tok.value === "[")) {
			const closePunct = tok.value === "{" ? "}" : "]";
			const closeIdx = findMatchingClose(code, i, tok.value, closePunct);
			if (closeIdx !== -1 && closeIdx <= endIdx) {
				scanBindingPatternForTrailingUnderscore(
					code,
					i + 1,
					closeIdx - 1,
					file,
					violations,
				);
				i = closeIdx + 1;
				continue;
			}
		}
		if (tok.kind === "punct" && tok.value === "=") {
			i = skipBindingDefaultValue(code, i, endIdx);
			continue;
		}
		if (tok.kind === "ident") {
			const next = code[i + 1]?.token;
			const isPropertyRenameKey = next?.kind === "punct" && next.value === ":";
			if (isPropertyRenameKey) {
				i += 2;
				continue;
			}
			if (isTrailingUnderscoreIdent(tok.value)) {
				violations.push({
					ruleId: "trailing-underscore",
					file,
					line: tok.startLine,
					detail: `Declared identifier \`${tok.value}\` uses a trailing underscore.`,
				});
			}
		}
		i += 1;
	}
}

function scanParameterListForTrailingUnderscore(
	code: readonly IndexedCodeToken[],
	openParenIdx: number,
	closeParenIdx: number,
	file: string,
	violations: StyleViolation[],
): void {
	let i = openParenIdx + 1;
	while (i < closeParenIdx) {
		const tok = code[i]?.token;
		if (tok === undefined) {
			break;
		}
		if (tok.kind === "punct" && (tok.value === "," || tok.value === "...")) {
			i += 1;
			continue;
		}
		if (tok.kind === "ident" && CLASS_MODIFIERS.has(tok.value)) {
			const nextTok = code[i + 1]?.token;
			if (nextTok?.kind === "ident") {
				i += 1;
				continue;
			}
		}
		if (tok.kind === "punct" && (tok.value === "{" || tok.value === "[")) {
			const closePunct = tok.value === "{" ? "}" : "]";
			const closeIdx = findMatchingClose(code, i, tok.value, closePunct);
			if (closeIdx !== -1 && closeIdx < closeParenIdx) {
				scanBindingPatternForTrailingUnderscore(
					code,
					i + 1,
					closeIdx - 1,
					file,
					violations,
				);
				i = closeIdx + 1;
			}
		} else if (tok.kind === "ident") {
			if (isTrailingUnderscoreIdent(tok.value)) {
				violations.push({
					ruleId: "trailing-underscore",
					file,
					line: tok.startLine,
					detail: `Parameter \`${tok.value}\` uses a trailing underscore.`,
				});
			}
			i += 1;
		} else {
			i += 1;
		}
		i = skipParameterTail(code, i, closeParenIdx);
	}
}

function scanClassBody(
	code: readonly IndexedCodeToken[],
	openBraceIdx: number,
	closeBraceIdx: number,
	file: string,
	violations: StyleViolation[],
): void {
	let i = openBraceIdx + 1;
	while (i < closeBraceIdx) {
		const tok = code[i]?.token;
		if (tok === undefined) {
			break;
		}
		if (tok.kind === "punct" && tok.value === ";") {
			i += 1;
			continue;
		}
		if (
			tok.kind === "ident" &&
			tok.value === "static" &&
			code[i + 1]?.token.kind === "punct" &&
			code[i + 1]?.token.value === "{"
		) {
			const blockEnd = findMatchingClose(code, i + 1, "{", "}");
			if (blockEnd === -1) {
				break;
			}
			i = blockEnd + 1;
			continue;
		}
		if (tok.kind === "punct" && tok.value === "@") {
			i += 1;
			while (
				i < closeBraceIdx &&
				(code[i]?.token.kind === "ident" ||
					(code[i]?.token.kind === "punct" && code[i]?.token.value === "."))
			) {
				i += 1;
			}
			if (code[i]?.token.kind === "punct" && code[i]?.token.value === "(") {
				const parenEnd = findMatchingClose(code, i, "(", ")");
				if (parenEnd === -1) {
					break;
				}
				i = parenEnd + 1;
			}
			continue;
		}
		let cursor = i;
		while (cursor < closeBraceIdx) {
			const mod = code[cursor]?.token;
			if (mod === undefined) {
				break;
			}
			if (mod.kind === "ident" && CLASS_MODIFIERS.has(mod.value)) {
				const afterMod = code[cursor + 1]?.token;
				if (
					afterMod?.kind === "punct" &&
					(afterMod.value === "(" ||
						afterMod.value === ":" ||
						afterMod.value === "=" ||
						afterMod.value === ";" ||
						afterMod.value === "?" ||
						afterMod.value === "<")
				) {
					break;
				}
				cursor += 1;
				continue;
			}
			if (mod.kind === "punct" && mod.value === "*") {
				cursor += 1;
				continue;
			}
			break;
		}
		const member = code[cursor]?.token;
		if (member === undefined || cursor >= closeBraceIdx) {
			break;
		}
		if (member.kind === "ident" && member.value !== "constructor") {
			if (member.value.startsWith("_")) {
				violations.push({
					ruleId: "leading-underscore-member",
					file,
					line: member.startLine,
					detail: `Class member \`${member.value}\` starts with a leading underscore.`,
				});
			}
			if (isTrailingUnderscoreIdent(member.value)) {
				violations.push({
					ruleId: "trailing-underscore",
					file,
					line: member.startLine,
					detail: `Class member \`${member.value}\` uses a trailing underscore.`,
				});
			}
		}
		let advance = cursor;
		if (member.kind === "punct" && member.value === "[") {
			const keyEnd = findMatchingClose(code, cursor, "[", "]");
			if (keyEnd === -1) {
				break;
			}
			advance = keyEnd + 1;
		} else {
			advance = cursor + 1;
		}
		while (advance < closeBraceIdx) {
			const cur = code[advance]?.token;
			if (cur === undefined) {
				break;
			}
			if (cur.kind === "punct" && cur.value === ";") {
				advance += 1;
				break;
			}
			if (cur.kind === "punct" && cur.value === "(") {
				const parenEnd = findMatchingClose(code, advance, "(", ")");
				if (parenEnd === -1) {
					return;
				}
				advance = parenEnd + 1;
				continue;
			}
			if (cur.kind === "punct" && cur.value === "[") {
				const bracketEnd = findMatchingClose(code, advance, "[", "]");
				if (bracketEnd === -1) {
					return;
				}
				advance = bracketEnd + 1;
				continue;
			}
			if (cur.kind === "punct" && cur.value === "{") {
				const blockEnd = findMatchingClose(code, advance, "{", "}");
				if (blockEnd === -1) {
					return;
				}
				advance = blockEnd + 1;
				const closingBrace = code[blockEnd]?.token;
				const nextTok = code[advance]?.token;
				if (
					nextTok === undefined ||
					(closingBrace !== undefined &&
						nextTok.startLine > closingBrace.endLine) ||
					(nextTok.kind === "punct" && nextTok.value === ";")
				) {
					if (nextTok?.kind === "punct" && nextTok.value === ";") {
						advance += 1;
					}
					break;
				}
				continue;
			}
			const nextTok = code[advance + 1]?.token;
			if (
				nextTok !== undefined &&
				nextTok.startLine > cur.endLine &&
				cur.kind !== "punct"
			) {
				advance += 1;
				break;
			}
			advance += 1;
		}
		i = advance;
	}
}

function continuesAcrossLineBreak(lastTok: Token, nextTok: Token): boolean {
	const trailingContinuation =
		lastTok.kind === "punct" &&
		lastTok.value !== ";" &&
		lastTok.value !== ")" &&
		lastTok.value !== "]" &&
		lastTok.value !== "}" &&
		lastTok.value !== "++" &&
		lastTok.value !== "--";
	const leadingContinuation =
		nextTok.kind === "punct" &&
		(nextTok.value === "." ||
			nextTok.value === "?." ||
			nextTok.value === "?" ||
			nextTok.value === ":" ||
			nextTok.value === "&&" ||
			nextTok.value === "||" ||
			nextTok.value === "??" ||
			nextTok.value === "+" ||
			nextTok.value === "-");
	return trailingContinuation || leadingContinuation;
}

function scanSingleStatementEndLine(
	code: readonly IndexedCodeToken[],
	stmtStartIdx: number,
): { readonly endIdx: number; readonly endLine: number } {
	let parenDepth = 0;
	let braceDepth = 0;
	let bracketDepth = 0;
	const firstTok = code[stmtStartIdx]?.token;
	if (firstTok === undefined) {
		return { endIdx: stmtStartIdx, endLine: 0 };
	}
	let lastTok = firstTok;
	for (let i = stmtStartIdx; i < code.length; i += 1) {
		const tok = code[i]?.token;
		if (tok === undefined) {
			break;
		}
		if (
			i > stmtStartIdx &&
			parenDepth === 0 &&
			braceDepth === 0 &&
			bracketDepth === 0 &&
			tok.startLine > lastTok.endLine
		) {
			if (!continuesAcrossLineBreak(lastTok, tok)) {
				return { endIdx: i - 1, endLine: lastTok.endLine };
			}
		}
		if (tok.kind === "punct") {
			if (tok.value === "(") {
				parenDepth += 1;
			} else if (tok.value === ")") {
				parenDepth -= 1;
			} else if (tok.value === "{") {
				braceDepth += 1;
			} else if (tok.value === "}") {
				if (braceDepth === 0) {
					return {
						endIdx: Math.max(stmtStartIdx, i - 1),
						endLine: lastTok.endLine,
					};
				}
				braceDepth -= 1;
			} else if (tok.value === "[") {
				bracketDepth += 1;
			} else if (tok.value === "]") {
				bracketDepth -= 1;
			} else if (
				tok.value === ";" &&
				parenDepth === 0 &&
				braceDepth === 0 &&
				bracketDepth === 0
			) {
				return { endIdx: i, endLine: tok.endLine };
			}
		}
		lastTok = tok;
	}
	return { endIdx: code.length - 1, endLine: lastTok.endLine };
}

function checkNullableTypeAlias(
	code: readonly IndexedCodeToken[],
	typeKeywordIdx: number,
	file: string,
	violations: StyleViolation[],
): void {
	const nameTok = code[typeKeywordIdx + 1]?.token;
	if (nameTok === undefined || nameTok.kind !== "ident") {
		return;
	}
	let eqIdx = typeKeywordIdx + 2;
	if (code[eqIdx]?.token.kind === "punct" && code[eqIdx]?.token.value === "<") {
		const closeAngle = findMatchingAngleClose(code, eqIdx);
		if (closeAngle === -1) {
			return;
		}
		eqIdx = closeAngle + 1;
	}
	if (code[eqIdx]?.token.kind !== "punct" || code[eqIdx]?.token.value !== "=") {
		return;
	}

	let parenDepth = 0;
	let braceDepth = 0;
	let bracketDepth = 0;
	let angleDepth = 0;
	let hasTopLevelUnion = false;
	let currentArm: Token[] = [];
	const topLevelArms: Array<Token[]> = [];
	let prevTok = code[eqIdx]?.token;

	for (let i = eqIdx + 1; i < code.length; i += 1) {
		const tok = code[i]?.token;
		if (tok === undefined) {
			break;
		}
		const atZero =
			parenDepth === 0 &&
			braceDepth === 0 &&
			bracketDepth === 0 &&
			angleDepth === 0;
		if (atZero && tok.kind === "punct" && tok.value === ";") {
			break;
		}
		if (
			atZero &&
			prevTok !== undefined &&
			tok.startLine > prevTok.endLine &&
			!TYPE_CONTINUATION_NEXT.has(tok.value) &&
			!TYPE_CONTINUATION_PREV.has(prevTok.value) &&
			(STATEMENT_START_KEYWORDS.has(tok.value) ||
				(tok.kind === "punct" && tok.value === "}"))
		) {
			break;
		}
		if (tok.kind === "punct") {
			if (tok.value === "(") {
				parenDepth += 1;
			} else if (tok.value === ")") {
				parenDepth = Math.max(0, parenDepth - 1);
			} else if (tok.value === "{") {
				braceDepth += 1;
			} else if (tok.value === "}") {
				if (braceDepth === 0) {
					break;
				}
				braceDepth -= 1;
			} else if (tok.value === "[") {
				bracketDepth += 1;
			} else if (tok.value === "]") {
				bracketDepth = Math.max(0, bracketDepth - 1);
			} else if (
				tok.value === "<" &&
				parenDepth === 0 &&
				braceDepth === 0 &&
				bracketDepth === 0
			) {
				angleDepth += 1;
			} else if (
				tok.value === ">" &&
				parenDepth === 0 &&
				braceDepth === 0 &&
				bracketDepth === 0 &&
				angleDepth > 0
			) {
				angleDepth -= 1;
			} else if (
				tok.value === ">>" &&
				parenDepth === 0 &&
				braceDepth === 0 &&
				bracketDepth === 0 &&
				angleDepth > 0
			) {
				angleDepth = Math.max(0, angleDepth - 2);
			} else if (tok.value === "=>" && atZero) {
				return;
			} else if (tok.value === "|" && atZero) {
				hasTopLevelUnion = true;
				topLevelArms.push(currentArm);
				currentArm = [];
				prevTok = tok;
				continue;
			}
		}
		if (atZero) {
			currentArm.push(tok);
		}
		prevTok = tok;
	}
	topLevelArms.push(currentArm);

	if (!hasTopLevelUnion) {
		return;
	}
	for (const arm of topLevelArms) {
		const trimmed = arm.filter(
			(tok) =>
				!(tok.kind === "punct" && (tok.value === "(" || tok.value === ")")),
		);
		if (
			trimmed.length === 1 &&
			trimmed[0]?.kind === "ident" &&
			(trimmed[0].value === "null" || trimmed[0].value === "undefined")
		) {
			violations.push({
				ruleId: "nullable-type-alias",
				file,
				line: nameTok.startLine,
				detail: `Type alias \`${nameTok.value}\` includes \`| ${trimmed[0].value}\`.`,
			});
			return;
		}
	}
}

function scanCommentRules(
	allTokens: readonly Token[],
	filePath: string,
	isTestFile: boolean,
	violations: StyleViolation[],
): void {
	for (const token of allTokens) {
		if (token.kind !== "comment") {
			continue;
		}
		const text = token.value;
		if (text.startsWith("//")) {
			const body = text.slice(2);
			if (/^\s*\/?\s*@ts-nocheck\b/.test(body)) {
				violations.push({
					ruleId: "ts-nocheck",
					file: filePath,
					line: token.startLine,
					detail: "Do not use `@ts-nocheck`.",
				});
			}
			if (!isTestFile && /^\s*\/?\s*@ts-expect-error\b/.test(body)) {
				violations.push({
					ruleId: "ts-expect-error-in-prod",
					file: filePath,
					line: token.startLine,
					detail: "Do not use `@ts-expect-error` outside test files.",
				});
			}
			continue;
		}

		if (text.startsWith("/*")) {
			const isJsdoc = text.startsWith("/**") && text.length > 4;
			const inner = text.slice(2, text.endsWith("*/") ? -2 : undefined);
			if (/(?:^|\n)\s*\*?\s*@ts-nocheck\b/.test(inner)) {
				violations.push({
					ruleId: "ts-nocheck",
					file: filePath,
					line: token.startLine,
					detail: "Do not use `@ts-nocheck`.",
				});
			}
			if (!isTestFile && /(?:^|\n)\s*\*?\s*@ts-expect-error\b/.test(inner)) {
				violations.push({
					ruleId: "ts-expect-error-in-prod",
					file: filePath,
					line: token.startLine,
					detail: "Do not use `@ts-expect-error` outside test files.",
				});
			}
			if (!isJsdoc && text.includes("\n")) {
				violations.push({
					ruleId: "multiline-block-comment",
					file: filePath,
					line: token.startLine,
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
					line: token.startLine,
					detail: "JSDoc comment contains redundant `{Type}` annotation.",
				});
			}
		}
	}
}

export function scanSourceForGoogleStyle(
	source: string,
	filePath: string,
): StyleViolation[] {
	const violations: StyleViolation[] = [];
	const isTsx = filePath.endsWith(".tsx");
	const isTestFile = isTestFilePath(filePath);
	const allTokens = tokenizeSource(source, isTsx);

	scanCommentRules(allTokens, filePath, isTestFile, violations);

	const code: IndexedCodeToken[] = [];
	for (let idx = 0; idx < allTokens.length; idx += 1) {
		const tok = allTokens[idx];
		if (
			tok !== undefined &&
			tok.kind !== "comment" &&
			tok.kind !== "jsx-text"
		) {
			code.push({ token: tok, allIndex: idx });
		}
	}

	const doWhileClosingBraces = new Set<number>();

	for (let i = 0; i < code.length; i += 1) {
		const entry = code[i];
		if (entry === undefined) {
			continue;
		}
		const tok = entry.token;
		const prev = code[i - 1]?.token;
		const next = code[i + 1]?.token;

		if (tok.kind === "ident") {
			if (
				tok.value === "export" &&
				!(prev?.kind === "punct" && prev.value === ".")
			) {
				if (next?.kind === "ident" && next.value === "let") {
					violations.push({
						ruleId: "export-let",
						file: filePath,
						line: tok.startLine,
						detail: "Mutable `export let` declaration is disallowed.",
					});
				}
				if (
					next?.kind === "ident" &&
					(next.value === "const" ||
						next.value === "let" ||
						next.value === "var")
				) {
					const afterKind = code[i + 2]?.token;
					if (
						afterKind?.kind === "punct" &&
						(afterKind.value === "{" || afterKind.value === "[")
					) {
						violations.push({
							ruleId: "export-destructuring",
							file: filePath,
							line: tok.startLine,
							detail: "Do not export via destructuring; name exports directly.",
						});
					}
				}
			}

			if (
				tok.value === "parseInt" &&
				next?.kind === "punct" &&
				next.value === "("
			) {
				const closeParen = findMatchingClose(code, i + 1, "(", ")");
				if (closeParen !== -1 && isGlobalOrNumberCall(code, i, closeParen)) {
					const args = splitCallArguments(code, i + 1, closeParen);
					if (args.length === 1) {
						violations.push({
							ruleId: "decimal-parse-int",
							file: filePath,
							line: tok.startLine,
							detail:
								"Use `Number()` instead of `parseInt()` without a non-decimal radix.",
						});
					} else if (args.length === 2) {
						const radixArg = args[1];
						if (
							radixArg !== undefined &&
							radixArg.length === 1 &&
							radixArg[0]?.kind === "number" &&
							Number(radixArg[0].value.replaceAll("_", "")) === 10
						) {
							violations.push({
								ruleId: "decimal-parse-int",
								file: filePath,
								line: tok.startLine,
								detail:
									"Use `Number()` instead of base-10 `parseInt(..., 10)`.",
							});
						}
					}
				}
			}

			if (
				tok.value === "parseFloat" &&
				next?.kind === "punct" &&
				next.value === "("
			) {
				const closeParen = findMatchingClose(code, i + 1, "(", ")");
				if (closeParen !== -1 && isGlobalOrNumberCall(code, i, closeParen)) {
					violations.push({
						ruleId: "parse-float",
						file: filePath,
						line: tok.startLine,
						detail: "Use `Number()` instead of `parseFloat()`.",
					});
				}
			}

			if (
				tok.value === "interface" &&
				isStatementBoundary(prev, tok) &&
				next?.kind === "ident"
			) {
				const afterName = code[i + 2]?.token;
				if (
					afterName !== undefined &&
					((afterName.kind === "punct" &&
						(afterName.value === "{" || afterName.value === "<")) ||
						(afterName.kind === "ident" && afterName.value === "extends"))
				) {
					if (/^I[A-Z]/.test(next.value)) {
						violations.push({
							ruleId: "i-prefix-interface",
							file: filePath,
							line: next.startLine,
							detail: `Interface \`${next.value}\` uses an \`I\` prefix.`,
						});
					}
					if (isTrailingUnderscoreIdent(next.value)) {
						violations.push({
							ruleId: "trailing-underscore",
							file: filePath,
							line: next.startLine,
							detail: `Interface \`${next.value}\` uses a trailing underscore.`,
						});
					}
				}
			}

			if (
				tok.value === "type" &&
				isStatementBoundary(prev, tok) &&
				next?.kind === "ident"
			) {
				checkNullableTypeAlias(code, i, filePath, violations);
				if (isTrailingUnderscoreIdent(next.value)) {
					const afterName = code[i + 2]?.token;
					if (
						afterName?.kind === "punct" &&
						(afterName.value === "=" || afterName.value === "<")
					) {
						violations.push({
							ruleId: "trailing-underscore",
							file: filePath,
							line: next.startLine,
							detail: `Type alias \`${next.value}\` uses a trailing underscore.`,
						});
					}
				}
			}

			if (
				(tok.value === "const" || tok.value === "let" || tok.value === "var") &&
				!(
					prev?.kind === "punct" &&
					(prev.value === "." || prev.value === "as")
				) &&
				!(prev?.kind === "ident" && prev.value === "as")
			) {
				if (next?.kind === "ident") {
					const afterName = code[i + 2]?.token;
					if (
						afterName?.kind === "punct" &&
						(afterName.value === "=" ||
							afterName.value === ":" ||
							afterName.value === ";" ||
							afterName.value === ",")
					) {
						if (isTrailingUnderscoreIdent(next.value)) {
							violations.push({
								ruleId: "trailing-underscore",
								file: filePath,
								line: next.startLine,
								detail: `Variable \`${next.value}\` uses a trailing underscore.`,
							});
						}
					}
				} else if (
					next?.kind === "punct" &&
					(next.value === "{" || next.value === "[")
				) {
					const closePunct = next.value === "{" ? "}" : "]";
					const closeIdx = findMatchingClose(
						code,
						i + 1,
						next.value,
						closePunct,
					);
					if (closeIdx !== -1) {
						scanBindingPatternForTrailingUnderscore(
							code,
							i + 2,
							closeIdx - 1,
							filePath,
							violations,
						);
					}
				}
			}

			if (
				tok.value === "function" &&
				!(prev?.kind === "punct" && prev.value === ".")
			) {
				const nameIdx =
					next?.kind === "punct" && next.value === "*" ? i + 2 : i + 1;
				const fnName = code[nameIdx]?.token;
				if (
					fnName?.kind === "ident" &&
					isTrailingUnderscoreIdent(fnName.value)
				) {
					violations.push({
						ruleId: "trailing-underscore",
						file: filePath,
						line: fnName.startLine,
						detail: `Function \`${fnName.value}\` uses a trailing underscore.`,
					});
				}
				let paramIdx = fnName?.kind === "ident" ? nameIdx + 1 : nameIdx;
				if (
					code[paramIdx]?.token.kind === "punct" &&
					code[paramIdx]?.token.value === "<"
				) {
					const closeAngle = findMatchingAngleClose(code, paramIdx);
					if (closeAngle !== -1) {
						paramIdx = closeAngle + 1;
					}
				}
				if (
					code[paramIdx]?.token.kind === "punct" &&
					code[paramIdx]?.token.value === "("
				) {
					const closeParen = findMatchingClose(code, paramIdx, "(", ")");
					if (closeParen !== -1) {
						scanParameterListForTrailingUnderscore(
							code,
							paramIdx,
							closeParen,
							filePath,
							violations,
						);
					}
				}
			}

			if (
				tok.value === "class" &&
				!(prev?.kind === "punct" && prev.value === ".")
			) {
				if (next?.kind === "ident" && isTrailingUnderscoreIdent(next.value)) {
					violations.push({
						ruleId: "trailing-underscore",
						file: filePath,
						line: next.startLine,
						detail: `Class \`${next.value}\` uses a trailing underscore.`,
					});
				}
				let braceIdx = i + 1;
				while (braceIdx < code.length) {
					const scanTok = code[braceIdx]?.token;
					if (scanTok === undefined) {
						break;
					}
					if (scanTok.kind === "punct" && scanTok.value === "{") {
						const closeBrace = findMatchingClose(code, braceIdx, "{", "}");
						if (closeBrace !== -1) {
							scanClassBody(code, braceIdx, closeBrace, filePath, violations);
						}
						break;
					}
					if (scanTok.kind === "punct" && scanTok.value === ";") {
						break;
					}
					braceIdx += 1;
				}
			}

			if (
				(tok.value === "Array" || tok.value === "ReadonlyArray") &&
				!(prev?.kind === "punct" && prev.value === ".") &&
				!(prev?.kind === "ident" && prev.value === "new") &&
				next?.kind === "punct" &&
				next.value === "<"
			) {
				const closeAngle = findMatchingAngleClose(code, i + 1);
				if (closeAngle !== -1) {
					const innerTokens = code
						.slice(i + 2, closeAngle)
						.map((item) => item.token);
					if (isSimpleArrayTypeArg(innerTokens)) {
						const innerText = innerTokens.map((t) => t.value).join("");
						const replacement =
							tok.value === "ReadonlyArray"
								? `readonly ${innerText}[]`
								: `${innerText}[]`;
						violations.push({
							ruleId: "array-simple",
							file: filePath,
							line: tok.startLine,
							detail: `Use \`${replacement}\` instead of \`${tok.value}<${innerText}>\`.`,
						});
					}
				}
			}

			if (
				tok.value === "catch" &&
				prev?.kind === "punct" &&
				prev.value === "}"
			) {
				let braceIdx = i + 1;
				if (
					code[braceIdx]?.token.kind === "punct" &&
					code[braceIdx]?.token.value === "("
				) {
					const closeParen = findMatchingClose(code, braceIdx, "(", ")");
					if (closeParen === -1) {
						continue;
					}
					scanParameterListForTrailingUnderscore(
						code,
						braceIdx,
						closeParen,
						filePath,
						violations,
					);
					braceIdx = closeParen + 1;
				}
				const openBraceEntry = code[braceIdx];
				const closeBraceEntry = code[braceIdx + 1];
				if (
					openBraceEntry?.token.kind === "punct" &&
					openBraceEntry.token.value === "{" &&
					closeBraceEntry?.token.kind === "punct" &&
					closeBraceEntry.token.value === "}"
				) {
					let hasComment = false;
					for (
						let allIdx = openBraceEntry.allIndex + 1;
						allIdx < closeBraceEntry.allIndex;
						allIdx += 1
					) {
						if (allTokens[allIdx]?.kind === "comment") {
							hasComment = true;
							break;
						}
					}
					if (!hasComment) {
						violations.push({
							ruleId: "empty-catch",
							file: filePath,
							line: tok.startLine,
							detail:
								"Empty `catch` block must include an explanatory comment.",
						});
					}
				}
			}

			if (
				tok.value === "do" &&
				!isPropertyNameContext(prev, next) &&
				!(prev?.kind === "punct" && prev.value === ":") &&
				next !== undefined &&
				!(next.kind === "punct" && next.value === "(")
			) {
				if (next.kind === "punct" && next.value === "{") {
					const closeBrace = findMatchingClose(code, i + 1, "{", "}");
					if (closeBrace !== -1) {
						doWhileClosingBraces.add(closeBrace);
					}
				} else {
					violations.push({
						ruleId: "multiline-unbraced",
						file: filePath,
						line: tok.startLine,
						detail: "`do` loop body must use braces `{}`.",
					});
				}
			}

			if (tok.value === "for" && !isPropertyNameContext(prev, next)) {
				let openParenIdx = i + 1;
				if (
					code[openParenIdx]?.token.kind === "ident" &&
					code[openParenIdx]?.token.value === "await"
				) {
					openParenIdx += 1;
				}
				if (
					code[openParenIdx]?.token.kind === "punct" &&
					code[openParenIdx]?.token.value === "("
				) {
					const closeParenIdx = findMatchingClose(code, openParenIdx, "(", ")");
					const bodyTok = code[closeParenIdx + 1]?.token;
					if (
						closeParenIdx !== -1 &&
						bodyTok !== undefined &&
						!(
							bodyTok.kind === "punct" &&
							(bodyTok.value === "{" || bodyTok.value === ":")
						)
					) {
						violations.push({
							ruleId: "multiline-unbraced",
							file: filePath,
							line: tok.startLine,
							detail: "`for` loop body must use braces `{}`.",
						});
					}
				}
			}

			if (
				tok.value === "while" &&
				!isPropertyNameContext(prev, next) &&
				next?.kind === "punct" &&
				next.value === "("
			) {
				const isDoWhileTail =
					prev?.kind === "punct" &&
					prev.value === "}" &&
					doWhileClosingBraces.has(i - 1);
				if (!isDoWhileTail) {
					const closeParenIdx = findMatchingClose(code, i + 1, "(", ")");
					const bodyTok = code[closeParenIdx + 1]?.token;
					if (
						closeParenIdx !== -1 &&
						bodyTok !== undefined &&
						!(
							bodyTok.kind === "punct" &&
							(bodyTok.value === "{" || bodyTok.value === ":")
						)
					) {
						violations.push({
							ruleId: "multiline-unbraced",
							file: filePath,
							line: tok.startLine,
							detail: "`while` loop body must use braces `{}`.",
						});
					}
				}
			}

			if (
				tok.value === "else" &&
				!isPropertyNameContext(prev, next) &&
				next !== undefined
			) {
				const isBracedOrElseIf =
					(next.kind === "punct" && next.value === "{") ||
					(next.kind === "ident" && next.value === "if");
				if (!isBracedOrElseIf) {
					violations.push({
						ruleId: "multiline-unbraced",
						file: filePath,
						line: tok.startLine,
						detail: "`else` branch must use braces `{}`.",
					});
				}
			}

			if (
				tok.value === "if" &&
				!isPropertyNameContext(prev, next) &&
				next?.kind === "punct" &&
				next.value === "("
			) {
				const closeParenIdx = findMatchingClose(code, i + 1, "(", ")");
				const closeParenTok = code[closeParenIdx]?.token;
				const bodyStartIdx = closeParenIdx + 1;
				const bodyTok = code[bodyStartIdx]?.token;
				if (
					closeParenIdx !== -1 &&
					closeParenTok !== undefined &&
					bodyTok !== undefined &&
					!(
						bodyTok.kind === "punct" &&
						(bodyTok.value === "{" || bodyTok.value === ":")
					)
				) {
					const stmtEnd = scanSingleStatementEndLine(code, bodyStartIdx);
					const afterStmt = code[stmtEnd.endIdx + 1]?.token;
					const hasElse =
						afterStmt?.kind === "ident" && afterStmt.value === "else";
					const isSingleLine =
						closeParenTok.endLine === tok.startLine &&
						bodyTok.startLine === tok.startLine &&
						stmtEnd.endLine === tok.startLine;
					if (!isSingleLine || hasElse) {
						violations.push({
							ruleId: "multiline-unbraced",
							file: filePath,
							line: tok.startLine,
							detail: "Multi-line or `if/else` statement must use braces `{}`.",
						});
					}
				}
			}
		}

		if (
			tok.kind === "punct" &&
			tok.value === "[" &&
			next?.kind === "punct" &&
			next.value === "]" &&
			prev !== undefined &&
			prev.endLine === tok.startLine &&
			prev.kind === "punct"
		) {
			if (prev.value === ")") {
				const openParen = findMatchingOpen(code, i - 1, "(", ")");
				const beforeParen = code[openParen - 1]?.token;
				const isControlHeader =
					beforeParen?.kind === "ident" &&
					(CONTROL_PAREN_KEYWORDS.has(beforeParen.value) ||
						beforeParen.value === "switch" ||
						beforeParen.value === "catch");
				if (openParen !== -1 && !isControlHeader) {
					violations.push({
						ruleId: "array-simple",
						file: filePath,
						line: tok.startLine,
						detail:
							"Use `Array<...>` instead of `(...)[]` for complex array types.",
					});
				}
			} else if (prev.value === "}") {
				const openBrace = findMatchingOpen(code, i - 1, "{", "}");
				const beforeBrace = code[openBrace - 1]?.token;
				const isStatementBlock =
					beforeBrace === undefined ||
					(beforeBrace.kind === "ident" &&
						NON_TYPE_BLOCK_PREFIXES.has(beforeBrace.value));
				if (openBrace !== -1 && !isStatementBlock) {
					violations.push({
						ruleId: "array-simple",
						file: filePath,
						line: tok.startLine,
						detail:
							"Use `Array<{...}>` instead of `{...}[]` for object array types.",
					});
				}
			} else if (prev.value === ">") {
				const openAngle = findMatchingAngleOpen(code, i - 1);
				const beforeAngle = code[openAngle - 1]?.token;
				if (openAngle !== -1 && beforeAngle?.kind === "ident") {
					violations.push({
						ruleId: "array-simple",
						file: filePath,
						line: tok.startLine,
						detail:
							"Use `Array<Generic<T>>` instead of `Generic<T>[]` for generic array types.",
					});
				}
			} else if (prev.value === "]") {
				const openBracket = findMatchingOpen(code, i - 1, "[", "]");
				if (openBracket !== -1 && openBracket < i - 2) {
					violations.push({
						ruleId: "array-simple",
						file: filePath,
						line: tok.startLine,
						detail:
							"Use `Array<...>` instead of tuple or indexed-access `...[]` array syntax.",
					});
				}
			}
		}
	}

	return violations;
}

interface BiomeDiagnosticLocation {
	readonly path?: string;
	readonly start?: { readonly line?: number };
}

interface BiomeDiagnostic {
	readonly category?: string;
	readonly message?: string;
	readonly location?: BiomeDiagnosticLocation;
}

interface BiomeJsonReport {
	readonly diagnostics?: readonly BiomeDiagnostic[];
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

export function runBiomeStrictLint(
	files: readonly string[],
	repoRoot: string,
	configPath: string,
	pathBase = repoRoot,
): StyleViolation[] {
	if (files.length === 0) {
		return [];
	}
	const biomeBin = findBiomeBinary(repoRoot);
	const violations: StyleViolation[] = [];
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
			if (diag.category === undefined) {
				continue;
			}
			const ruleId = BIOME_CATEGORY_TO_RULE_ID.get(diag.category);
			if (ruleId === undefined) {
				continue;
			}
			const rawPath = diag.location?.path ?? "";
			const file = normalizeRepoPath(rawPath, pathBase);
			const line = diag.location?.start?.line ?? 1;
			violations.push({
				ruleId,
				file,
				line,
				detail: diag.message ?? diag.category,
			});
		}
	}

	return violations;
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
		["ls-files", "--cached", "--", "*.ts", "*.tsx"],
		{
			cwd: repoRoot,
			encoding: "utf8",
		},
	);
	return output
		.split("\n")
		.map((line) => line.trim())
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

	const scannerViolations: StyleViolation[] = [];
	let biomeViolations: StyleViolation[];
	if (args.mode === "staged") {
		const snapshotDir = realpathSync(
			mkdtempSync(join(tmpdir(), "pupa-google-staged-")),
		);
		try {
			const snapshotFiles: string[] = [];
			for (const file of targetFiles) {
				const content = readStagedFile(repoRoot, file);
				scannerViolations.push(...scanSourceForGoogleStyle(content, file));
				const snapshotPath = join(snapshotDir, file);
				mkdirSync(dirname(snapshotPath), { recursive: true });
				writeFileSync(snapshotPath, content, "utf8");
				snapshotFiles.push(snapshotPath);
			}
			biomeViolations = runBiomeStrictLint(
				snapshotFiles,
				repoRoot,
				strictConfigPath,
				snapshotDir,
			);
		} finally {
			rmSync(snapshotDir, { recursive: true, force: true });
		}
	} else {
		for (const file of targetFiles) {
			const absPath = isAbsolute(file) ? file : join(repoRoot, file);
			const content = readFileSync(absPath, "utf8");
			scannerViolations.push(...scanSourceForGoogleStyle(content, file));
		}
		const biomeFiles = targetFiles.map((file) =>
			isAbsolute(file) ? file : join(repoRoot, file),
		);
		biomeViolations = runBiomeStrictLint(
			biomeFiles,
			repoRoot,
			strictConfigPath,
		);
	}
	const allViolations = [...scannerViolations, ...biomeViolations];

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
