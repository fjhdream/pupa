// Proves that the change from a base commit to the working tree only moved
// files.
//   node scripts/move-only-check.ts <base>
// A renamed or edited .ts or .tsx file must equal its base version once
// types are stripped, whitespace is collapsed, imports are compared as a set
// of bindings, and every relative specifier is resolved to the path it names,
// followed through the renames, and to the module when it enters a module
// from outside. Any other renamed or edited text file must equal its base
// version with the renamed paths replaced. The only file that may be added is
// a module index made of export-from statements.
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

// `file` is where the source sits in its own tree. `importer` is where it
// sits after the move, which decides whether an import enters a module.
const shapeOf = (
	source: string,
	file: string,
	importer: string,
	tree: Tree,
	renames: ReadonlyMap<string, string>,
): Shape => {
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
	// Comments on lines of their own do not run. Comments after code stay,
	// since telling them from `//` inside a string needs a parser.
	const js = (
		file.endsWith(".ts") ? stripTypeScriptTypes(source) : source
	).replace(/^[ \t]*(\/\/[^\n]*|\/\*[\s\S]*?\*\/)[ \t]*$/gm, "");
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

// A longer path can make the formatter wrap a call, which moves line breaks
// and adds a trailing comma. Neither changes what the code does.
const layoutless = (code: string) =>
	code
		.replace(/\s+/g, " ")
		.replace(/ ?([^\w$ ]) ?/g, "$1")
		.replace(/,([)\]}])/g, "$1")
		.trim();

// A longer path widens a Markdown table, and the formatter re-pads every
// row of it, so padding and the width of a separator row do not count.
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
			const a = shapeOf(was, old, path, before, renames);
			const b = shapeOf(is, path, path, now, new Map());
			// An index may re-export more or fewer of its own module's names.
			const counts = (binding: string) =>
				!isIndex(path) || !binding.startsWith(`export <${moduleOf(path)}/`);
			const lost = a.bindings.filter(
				(x) => counts(x) && !b.bindings.includes(x),
			);
			const gained = b.bindings.filter(
				(x) => counts(x) && !a.bindings.includes(x),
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
			const { bindings, rest } = shapeOf(
				now.read(path),
				path,
				path,
				now,
				new Map(),
			);
			const outside = bindings.filter(
				(binding) => !binding.startsWith(`export <${module}/`),
			);
			// A file of types alone strips to nothing and cannot change behavior.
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
