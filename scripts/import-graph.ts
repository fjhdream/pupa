import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const repo = fileURLToPath(new URL("..", import.meta.url));

const relativeSpecifier =
	/\bfrom\s+["'](\.{1,2}\/[^"']+)["']|\bimport\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g;

export const toRepoPath = (file: string) =>
	relative(repo, file).split(sep).join("/");

export const relativeImportsOf = (file: string): string[] => {
	const source = readFileSync(file, "utf8");
	const targets = new Set<string>();
	for (const match of source.matchAll(relativeSpecifier)) {
		const specifier = match[1] ?? match[2];
		if (specifier === undefined) continue;
		const target = resolve(dirname(file), specifier);
		if (existsSync(target)) targets.add(target);
	}
	return [...targets];
};

export const sourceFilesUnder = (dir: string): string[] =>
	readdirSync(dir, { withFileTypes: true, recursive: true })
		.filter(
			(entry) =>
				entry.isFile() &&
				/\.tsx?$/.test(entry.name) &&
				!entry.parentPath.split(sep).includes("node_modules"),
		)
		.map((entry) => join(entry.parentPath, entry.name));

// A module is one folder under a module root. Code outside the module
// reaches it only through the module's index file.
export const moduleRoots = ["src/server/modules", "web/src/features"];

export const moduleOf = (path: string) => {
	for (const root of moduleRoots) {
		if (!path.startsWith(`${root}/`)) continue;
		const [name, ...rest] = path.slice(root.length + 1).split("/");
		if (rest.length > 0) return `${root}/${name}`;
	}
	return undefined;
};

export const closureOf = (entry: string): Set<string> => {
	const reached = new Set<string>();
	const pending = [entry];
	for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
		if (reached.has(file)) continue;
		reached.add(file);
		pending.push(...relativeImportsOf(file));
	}
	return reached;
};
