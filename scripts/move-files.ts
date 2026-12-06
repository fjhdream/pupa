// Moves files and rewrites every reference to them, so a move changes no
// behavior.
//   node scripts/move-files.ts <from>=<to> ...
// Paths are relative to the repository root. Every relative specifier in a
// tracked .ts or .tsx file is recomputed. Code outside a module that imported
// a file now inside it is pointed at the module's index.ts, which re-exports
// the names it used. Tests keep importing the file itself. Repository paths in
// every tracked text file are replaced. Run it again after it has run and it
// changes nothing. Format afterwards with `pnpm format`.
import { execFileSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join, posix } from "node:path";
import { moduleOf } from "./import-graph.ts";

export const git = (root: string, ...args: string[]) =>
	execFileSync("git", args, { cwd: root, encoding: "utf8" });

export const isTest = (path: string) => /\.test\.tsx?$/.test(path);
export const isCode = (path: string) => /\.tsx?$/.test(path);
// Tests and verification harnesses pin a module's internals, so they keep
// importing the file itself instead of the module's index.
export const pinsInternals = (path: string) =>
	isTest(path) || path.startsWith(".claude/");

// `import … from "x"`, `export … from "x"` and `import "x"`.
export const statement =
	/\b(import|export)(\s+[\w*{}\s,$]*?\s*from\s*|\s*)(["'])([^"'\n]+)\3/g;
export const relativeLiteral = /(["'])(\.{1,2}\/[^"'\n]*)\1/g;

export const resolveFrom = (file: string, specifier: string) =>
	posix
		.normalize(posix.join(posix.dirname(file), specifier))
		.replace(/\/$/, "");

export const specifierFor = (file: string, target: string) => {
	const specifier = posix.relative(posix.dirname(file), target);
	return specifier.startsWith(".") ? specifier : `./${specifier}`;
};

export type Binding = { name: string; local: string; type: boolean };

// The names a named import or export clause brings in, or undefined for a
// default or namespace import, which a module index cannot re-export by name.
export const namesIn = (clause: string): Binding[] | undefined => {
	const braces = clause.match(/^\s*(type\s+)?\{([^}]*)\}\s*from\s*$/);
	if (braces === null) return undefined;
	const allType = braces[1] !== undefined;
	return (braces[2] ?? "")
		.split(",")
		.map((part) => part.trim())
		.filter((part) => part !== "")
		.map((part) => {
			const type = allType || part.startsWith("type ");
			const [name = "", local = name] = part
				.replace(/^type\s+/, "")
				.split(/\s+as\s+/);
			return { name, local, type };
		});
};

export const renamePaths = (
	text: string,
	moves: ReadonlyMap<string, string>,
) => {
	let out = text;
	for (const [from, to] of [...moves].sort(
		(a, b) => b[0].length - a[0].length,
	)) {
		const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		out = out.replace(new RegExp(`(?<![\\w.-])${escaped}(?![\\w-])`, "g"), to);
	}
	return out;
};

const exportFrom = /export\s+(type\s+)?\{([^}]*)\}\s*from\s*"(\.\/[^"]+)";?/g;

const renderIndex = (
	exports: Map<string, { values: Set<string>; types: Set<string> }>,
) =>
	[...exports]
		.sort(([a], [b]) => a.localeCompare(b))
		.flatMap(([specifier, { values, types }]) => [
			...(values.size > 0
				? [`export { ${[...values].sort().join(", ")} } from "${specifier}";`]
				: []),
			...(types.size > 0
				? [
						`export type { ${[...types].sort().join(", ")} } from "${specifier}";`,
					]
				: []),
		])
		.join("\n")
		.concat("\n");

export const moveFiles = (
	root: string,
	pairs: readonly (readonly [string, string])[],
) => {
	const moves = new Map<string, string>();
	const problems: string[] = [];
	for (const [from, to] of pairs) {
		if (existsSync(join(root, from))) moves.set(from, to);
		else if (!existsSync(join(root, to)))
			problems.push(`${from}: no such file`);
	}
	// Symlinks stay as they are; the files they point at are tracked too.
	const tracked = git(root, "ls-files")
		.split("\n")
		.filter(
			(path) =>
				path !== "" &&
				existsSync(join(root, path)) &&
				lstatSync(join(root, path)).isFile(),
		);
	const files = new Set(tracked);
	const dirs = new Set(
		tracked.flatMap((path) =>
			path
				.split("/")
				.slice(0, -1)
				.map((_, i, parts) => parts.slice(0, i + 1).join("/")),
		),
	);
	const after = (path: string) => moves.get(path) ?? path;
	const indexes = new Map<
		string,
		Map<string, { values: Set<string>; types: Set<string> }>
	>();

	const rewrite = (file: string, source: string) => {
		const moved = after(file);
		const clauses = new Map<number, string>();
		for (const match of source.matchAll(statement)) {
			const [, keyword = "", clause = ""] = match;
			clauses.set(match.index + keyword.length + clause.length, clause);
		}
		return source.replace(
			relativeLiteral,
			(whole, quote: string, specifier: string, offset: number) => {
				const target = resolveFrom(file, specifier);
				if (!files.has(target) && !dirs.has(target)) {
					if (moved !== file) {
						problems.push(`${file}: ${specifier} names no tracked path`);
					}
					return whole;
				}
				let next = after(target);
				if (next === target && moved === file) return whole;
				const module = moduleOf(next);
				if (
					module !== undefined &&
					moduleOf(moved) !== module &&
					next !== `${module}/index.ts` &&
					!pinsInternals(moved)
				) {
					const clause = clauses.get(offset);
					const names = clause === undefined ? undefined : namesIn(clause);
					if (names === undefined) {
						problems.push(
							`${file}: ${specifier} reaches inside ${module}; route it through ${module}/index.ts by hand`,
						);
						return whole;
					}
					const index = `${module}/index.ts`;
					const exports = indexes.get(index) ?? new Map();
					indexes.set(index, exports);
					const from = specifierFor(index, next);
					const entry = exports.get(from) ?? {
						values: new Set(),
						types: new Set(),
					};
					exports.set(from, entry);
					for (const { name, type } of names) {
						(type ? entry.types : entry.values).add(name);
					}
					next = index;
				}
				const slash = specifier.endsWith("/") ? "/" : "";
				return `${quote}${specifierFor(moved, next)}${slash}${quote}`;
			},
		);
	};

	const writes = new Map<string, string>();
	for (const file of tracked) {
		const source = readFileSync(join(root, file), "utf8");
		if (source.includes("\0")) continue;
		const out = renamePaths(
			isCode(file) ? rewrite(file, source) : source,
			moves,
		);
		if (out !== source) writes.set(file, out);
	}
	for (const [index, exports] of indexes) {
		const path = join(root, index);
		if (!existsSync(path)) continue;
		const text = readFileSync(path, "utf8");
		if (text.replace(exportFrom, "").trim() !== "") {
			problems.push(
				`${index}: keep it to export-from statements so new names can be merged in`,
			);
			continue;
		}
		for (const [, type, names = "", from = ""] of text.matchAll(exportFrom)) {
			const entry = exports.get(from) ?? {
				values: new Set(),
				types: new Set(),
			};
			exports.set(from, entry);
			for (const name of names.split(",").map((part) => part.trim())) {
				if (name !== "") (type ? entry.types : entry.values).add(name);
			}
		}
	}
	if (problems.length > 0) return { moves, problems };

	for (const [file, text] of writes) writeFileSync(join(root, file), text);
	for (const [from, to] of moves) {
		mkdirSync(join(root, posix.dirname(to)), { recursive: true });
		git(root, "mv", from, to);
	}
	for (const [index, exports] of indexes) {
		for (const { values, types } of exports.values()) {
			for (const name of values) types.delete(name);
		}
		writeFileSync(join(root, index), renderIndex(exports));
		git(root, "add", index);
	}
	return { moves, problems };
};

if (import.meta.main) {
	const root = git(process.cwd(), "rev-parse", "--show-toplevel").trim();
	const pairs = process.argv.slice(2).map((arg) => {
		const [from, to] = arg.split("=");
		if (from === undefined || to === undefined) {
			throw new Error(`Write each move as <from>=<to>, not ${arg}.`);
		}
		return [from, to] as const;
	});
	const { moves, problems } = moveFiles(root, pairs);
	if (problems.length > 0) {
		process.stderr.write(
			`Nothing moved:\n${problems.map((p) => `  ${p}\n`).join("")}`,
		);
		process.exit(1);
	}
	process.stdout.write(`Moved ${moves.size} files.\n`);
}
