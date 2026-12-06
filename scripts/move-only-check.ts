import { existsSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { moduleOf } from "./import-graph.ts";
import {
	git,
	isCode,
	namesIn,
	relativeLiteral,
	renamePaths,
	resolveFrom,
	statement,
} from "./move-files.ts";

type Tree = {
	files: Set<string>;
	dirs: Set<string>;
	read: (path: string) => string;
	follow: (path: string) => string;
};

const dirsOf = (files: Iterable<string>) =>
	new Set(
		[...files].flatMap((path) =>
			path
				.split("/")
				.slice(0, -1)
				.map((_, i, parts) => parts.slice(0, i + 1).join("/")),
		),
	);

const wholeStatement = new RegExp(`${statement.source}\\s*;?`, "g");

type Shape = { bindings: string[]; rest: string };

const shapeOf = (
	source: string,
	file: string,
	tree: Tree,
	renames: ReadonlyMap<string, string>,
): Shape => {
	const importer = tree.follow(file);
	const key = (specifier: string) => {
		if (!specifier.startsWith(".")) return specifier;
		const target = resolveFrom(file, specifier);
		if (!tree.files.has(target) && !tree.dirs.has(target)) return specifier;
		const next = tree.follow(target);
		const module = moduleOf(next);
		return module !== undefined && moduleOf(importer) !== module
			? `<${module}>`
			: `<${next}>`;
	};
	const bindings: string[] = [];
	const js = stripComments(
		file.endsWith(".ts") ? stripTypeScriptTypes(source) : source,
	);
	const rest = js
		.replace(
			wholeStatement,
			(
				_,
				keyword: string,
				clause: string,
				_quote: string,
				specifier: string,
			) => {
				const from = key(specifier);
				const names = namesIn(clause);
				if (clause.trim() === "") bindings.push(`${keyword} ${from}`);
				else if (names === undefined) {
					bindings.push(
						`${keyword} ${from} ${clause.replace(/\s+/g, " ").trim()}`,
					);
				} else {
					for (const { name, local } of names) {
						bindings.push(`${keyword} ${from} ${name} as ${local}`);
					}
				}
				return " ";
			},
		)
		.replace(relativeLiteral, (_, quote: string, specifier: string) => {
			return `${quote}${key(specifier)}${quote}`;
		});
	return {
		bindings: bindings.sort(),
		rest: layoutless(renamePaths(rest, renames)),
	};
};

const regexPrecedingKeywords = new Set([
	"await",
	"case",
	"default",
	"delete",
	"do",
	"else",
	"export",
	"in",
	"instanceof",
	"new",
	"of",
	"return",
	"throw",
	"typeof",
	"void",
	"yield",
]);

const isWordChar = (ch: string | undefined) =>
	ch !== undefined && /[\w$]/.test(ch);

const canStartRegex = (prev: string | undefined) => {
	if (prev === undefined) return true;
	if (prev === "<") return false;
	if (prev === ")" || prev === "]" || prev === "++" || prev === "--") {
		return false;
	}
	if (isWordChar(prev[0])) return regexPrecedingKeywords.has(prev);
	if (prev[0] === '"' || prev[0] === "'" || prev[0] === "`") return false;
	return true;
};

type Token = { kind: "literal" | "code" | "space" | "comment"; value: string };

const scanQuoted = (code: string, start: number, quote: string) => {
	let i = start + 1;
	while (i < code.length) {
		const ch = code[i];
		if (ch === "\\") {
			i += 2;
			continue;
		}
		if (ch === quote) return i + 1;
		if (ch === "\n") return i;
		i += 1;
	}
	return i;
};

const scanRegex = (code: string, start: number) => {
	let i = start + 1;
	let inClass = false;
	while (i < code.length) {
		const ch = code[i];
		if (ch === "\n") return undefined;
		if (ch === "\\") {
			i += 2;
			continue;
		}
		if (ch === "[") inClass = true;
		else if (ch === "]") inClass = false;
		else if (ch === "/" && !inClass) {
			i += 1;
			while (i < code.length && /[a-zA-Z]/.test(code[i] ?? "")) i += 1;
			return i;
		}
		i += 1;
	}
	return undefined;
};

const scanTemplateChunk = (code: string, start: number) => {
	let i = start + 1;
	while (i < code.length) {
		const ch = code[i];
		if (ch === "\\") {
			i += 2;
			continue;
		}
		if (ch === "`") return { end: i + 1, opensExpr: false };
		if (ch === "$" && code[i + 1] === "{") {
			return { end: i + 2, opensExpr: true };
		}
		i += 1;
	}
	return { end: i, opensExpr: false };
};

const tokenize = (code: string): Token[] => {
	const tokens: Token[] = [];
	const templateDepths: number[] = [];
	let braceDepth = 0;
	let prev: string | undefined;
	let i = 0;

	const push = (kind: Token["kind"], value: string) => {
		tokens.push({ kind, value });
		if (kind === "code" || kind === "literal") prev = value;
	};

	while (i < code.length) {
		const ch = code[i] ?? "";
		const next = code[i + 1];

		if (/\s/.test(ch)) {
			let end = i + 1;
			while (end < code.length && /\s/.test(code[end] ?? "")) end += 1;
			push("space", code.slice(i, end));
			i = end;
			continue;
		}
		if (ch === "/" && next === "/") {
			const nl = code.indexOf("\n", i + 2);
			const end = nl === -1 ? code.length : nl;
			push("comment", code.slice(i, end));
			i = end;
			continue;
		}
		if (ch === "/" && next === "*") {
			const close = code.indexOf("*/", i + 2);
			const end = close === -1 ? code.length : close + 2;
			push("comment", code.slice(i, end));
			i = end;
			continue;
		}
		if (ch === '"' || ch === "'") {
			const end = scanQuoted(code, i, ch);
			push("literal", code.slice(i, end));
			i = end;
			continue;
		}
		if (ch === "`") {
			const { end, opensExpr } = scanTemplateChunk(code, i);
			push("literal", code.slice(i, end));
			if (opensExpr) {
				braceDepth += 1;
				templateDepths.push(braceDepth);
			}
			i = end;
			continue;
		}
		if (ch === "/" && canStartRegex(prev)) {
			const end = scanRegex(code, i);
			if (end !== undefined) {
				push("literal", code.slice(i, end));
				i = end;
				continue;
			}
		}
		if (ch === "{") {
			braceDepth += 1;
			push("code", ch);
			i += 1;
			continue;
		}
		if (ch === "}") {
			if (templateDepths.at(-1) === braceDepth) {
				templateDepths.pop();
				braceDepth -= 1;
				const { end, opensExpr } = scanTemplateChunk(code, i);
				push("literal", code.slice(i, end));
				if (opensExpr) {
					braceDepth += 1;
					templateDepths.push(braceDepth);
				}
				i = end;
				continue;
			}
			braceDepth = Math.max(0, braceDepth - 1);
			push("code", ch);
			i += 1;
			continue;
		}
		if (isWordChar(ch)) {
			let end = i + 1;
			while (end < code.length && isWordChar(code[end])) end += 1;
			push("code", code.slice(i, end));
			i = end;
			continue;
		}
		if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
			push("code", ch + next);
			i += 2;
			continue;
		}
		push("code", ch);
		i += 1;
	}
	return tokens;
};

const stripComments = (code: string) =>
	tokenize(code)
		.map((token) =>
			token.kind === "comment"
				? token.value.replace(/[^\n]/g, " ")
				: token.value,
		)
		.join("");

const layoutless = (code: string) => {
	const tokens = tokenize(code).filter(
		(token) => token.kind === "code" || token.kind === "literal",
	);
	let out = "";
	let lastChar = "";
	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i];
		const next = tokens[i + 1];
		if (token === undefined) continue;
		if (
			token.kind === "code" &&
			token.value === "," &&
			next?.kind === "code" &&
			(next.value === ")" || next.value === "]" || next.value === "}")
		) {
			continue;
		}
		const firstChar = token.value[0] ?? "";
		if (
			out.length > 0 &&
			((isWordChar(lastChar) && isWordChar(firstChar)) ||
				(lastChar === "+" && firstChar === "+") ||
				(lastChar === "-" && firstChar === "-"))
		) {
			out += " ";
		}
		out += token.value;
		lastChar = token.value.at(-1) ?? "";
	}
	return out;
};

const padless = (text: string) =>
	text.replace(/[ \t]+/g, " ").replace(/-{3,}/g, "---");

const firstDifference = (a: string, b: string) => {
	let i = 0;
	while (i < a.length && a[i] === b[i]) i += 1;
	const from = Math.max(0, i - 60);
	return `base: …${a.slice(from, i + 60)}…\n    now:  …${b.slice(from, i + 60)}…`;
};

type Change = { status: string; before?: string; after?: string };

const changesBetween = (root: string, ...args: string[]) => {
	const fields = git(root, "diff", "--name-status", "-M", "-z", ...args)
		.split("\0")
		.filter((field) => field !== "");
	const changes: Change[] = [];
	for (let i = 0; i < fields.length; ) {
		const status = fields[i] ?? "";
		if (/^[RC]/.test(status)) {
			changes.push({
				status: status[0] ?? "",
				before: fields[i + 1],
				after: fields[i + 2],
			});
			i += 3;
		} else {
			const path = fields[i + 1];
			changes.push({
				status,
				before: status === "A" ? undefined : path,
				after: status === "D" ? undefined : path,
			});
			i += 2;
		}
	}
	return changes;
};

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

const isIndex = (path: string) => {
	const module = moduleOf(path);
	return path === `${module}/index.ts` || path === `${module}/index.tsx`;
};

// Git calls a small file whose relative paths changed a deletion and an
// addition. Pair those up: first by the renames `git mv` staged, then by a
// file name that only one deleted and one added file share.
const pairUpRenames = (root: string, base: string, changes: Change[]) => {
	const staged = new Map(
		changesBetween(root, "--cached", base)
			.filter((change) => change.status === "R")
			.map((change) => [change.before, change.after]),
	);
	const deleted = changes.filter((change) => change.status === "D");
	const added = changes.filter((change) => change.status === "A");
	const named = (name: string, list: Change[], side: "before" | "after") =>
		list.filter((change) => baseName(change[side] ?? "") === name);
	for (const gone of deleted) {
		const name = baseName(gone.before ?? "");
		const byStage = added.filter(
			(change) => staged.get(gone.before) === change.after,
		);
		const byName =
			named(name, deleted, "before").length === 1
				? named(name, added, "after")
				: [];
		const [match] =
			byStage.length === 1 ? byStage : byName.length === 1 ? byName : [];
		if (match === undefined || match.status !== "A") continue;
		match.status = "R";
		match.before = gone.before;
		gone.status = "paired";
	}
	return changes.filter((change) => change.status !== "paired");
};

export const checkMoveOnly = (root: string, base: string) => {
	const changes = pairUpRenames(root, base, changesBetween(root, base));
	const renames = new Map(
		changes
			.filter((change) => change.status === "R")
			.map((change) => [change.before ?? "", change.after ?? ""]),
	);
	const baseFiles = new Set(
		git(root, "ls-tree", "-r", "--name-only", base).split("\n").filter(Boolean),
	);
	const nowFiles = new Set(
		git(root, "ls-files")
			.split("\n")
			.filter((path) => path !== "" && existsSync(join(root, path))),
	);
	const before: Tree = {
		files: baseFiles,
		dirs: dirsOf(baseFiles),
		read: (path) => git(root, "show", `${base}:${path}`),
		follow: (path) => renames.get(path) ?? path,
	};
	const now: Tree = {
		files: nowFiles,
		dirs: dirsOf(nowFiles),
		read: (path) => readFileSync(join(root, path), "utf8"),
		follow: (path) => path,
	};

	const problems: string[] = [];
	const untracked = git(root, "ls-files", "--others", "--exclude-standard")
		.split("\n")
		.filter((path) => isCode(path));
	for (const path of untracked) {
		problems.push(`${path}: untracked; git add it or delete it`);
	}
	for (const { status, before: old, after: path } of changes) {
		if ((status === "R" || status === "M") && old && path) {
			const was = before.read(old);
			const is = now.read(path);
			if (was.includes("\0")) continue;
			if (!isCode(path)) {
				const expected = padless(renamePaths(was, renames));
				if (expected !== padless(is)) {
					problems.push(
						`${path}: changed beyond its renamed paths\n    ${firstDifference(expected, padless(is))}`,
					);
				}
				continue;
			}
			const a = shapeOf(was, old, before, renames);
			const b = shapeOf(is, path, now, new Map());
			const isOwnModuleReexport = (binding: string) =>
				isIndex(path) && binding.startsWith(`export <${moduleOf(path)}/`);
			const lost = a.bindings.filter(
				(x) => !isOwnModuleReexport(x) && !b.bindings.includes(x),
			);
			const gained = b.bindings.filter(
				(x) => !isOwnModuleReexport(x) && !a.bindings.includes(x),
			);
			if (lost.length > 0 || gained.length > 0) {
				problems.push(
					`${path}: imports changed\n    lost: ${lost.join(", ") || "none"}\n    gained: ${gained.join(", ") || "none"}`,
				);
			} else if (a.rest !== b.rest) {
				problems.push(
					`${path}: code changed\n    ${firstDifference(a.rest, b.rest)}`,
				);
			}
		} else if (status === "A" && path) {
			const module = moduleOf(path);
			const { bindings, rest } = shapeOf(now.read(path), path, now, new Map());
			const outside = bindings.filter(
				(binding) => !binding.startsWith(`export <${module}/`),
			);
			const typesOnly = bindings.length === 0 && rest === "";
			if (!typesOnly && (!isIndex(path) || rest !== "" || outside.length > 0)) {
				problems.push(
					`${path}: added; only a module index of export-from statements may be added`,
				);
			}
		} else {
			problems.push(
				`${old ?? path}: ${status === "D" ? "deleted" : `status ${status}`}`,
			);
		}
	}
	return { changes: changes.length, renames: renames.size, problems };
};

if (import.meta.main) {
	const base = process.argv[2];
	if (base === undefined) {
		process.stderr.write("Usage: node scripts/move-only-check.ts <base>\n");
		process.exit(2);
	}
	const root = git(process.cwd(), "rev-parse", "--show-toplevel").trim();
	const { changes, renames, problems } = checkMoveOnly(root, base);
	if (problems.length > 0) {
		process.stderr.write(
			`Not a pure move:\n${problems.map((p) => `  ${p}\n`).join("")}`,
		);
		process.exit(1);
	}
	process.stdout.write(
		`Pure move: ${renames} files renamed, ${changes - renames} other files changed only in paths.\n`,
	);
}
