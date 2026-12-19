import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";

const relativeSpecifier =
	/\bfrom\s+["'](\.{1,2}\/[^"']+)["']|\bimport\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g;

export function relativeImportsOf(file: string): string[] {
	const source = readFileSync(file, "utf8");
	const targets = new Set<string>();
	for (const match of source.matchAll(relativeSpecifier)) {
		const specifier = match[1] ?? match[2];
		if (specifier === undefined) continue;
		const target = resolve(dirname(file), specifier);
		if (existsSync(target)) targets.add(target);
	}
	return [...targets];
}

export function closureOf(root: string, entry: string): Set<string> {
	const reached = new Set<string>();
	const pending = [resolve(root, entry)];
	for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
		const path = relative(root, file).split(sep).join("/");
		if (reached.has(path)) continue;
		reached.add(path);
		pending.push(...relativeImportsOf(file));
	}
	return reached;
}
