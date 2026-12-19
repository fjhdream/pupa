import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const repo = fileURLToPath(new URL("..", import.meta.url));

export const toRepoPath = (file: string) =>
	relative(repo, file).split(sep).join("/");

export const sourceFilesUnder = (dir: string): string[] =>
	readdirSync(dir, { withFileTypes: true, recursive: true })
		.filter(
			(entry) =>
				entry.isFile() &&
				/\.tsx?$/.test(entry.name) &&
				!entry.parentPath.split(sep).includes("node_modules"),
		)
		.map((entry) => join(entry.parentPath, entry.name));

export const moduleRoots = ["src/server/modules", "web/src/features"];

export const moduleOf = (path: string) => {
	for (const root of moduleRoots) {
		if (!path.startsWith(`${root}/`)) continue;
		const [name, ...rest] = path.slice(root.length + 1).split("/");
		if (rest.length > 0) return `${root}/${name}`;
	}
	return undefined;
};
