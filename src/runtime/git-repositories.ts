import { lstatSync, statSync } from "node:fs";
import { join } from "node:path";

// Code in a repository reaches people through git, so the workspace sync never
// carries a repository and never writes into one.

function isDotGit(name: string): boolean {
	// The usual macOS and Windows disks open `.GIT` as `.git`.
	return name.toLowerCase() === ".git";
}

export function namesGitInternals(relPath: string): boolean {
	return relPath.split("/").some(isDotGit);
}

// A sandbox can leave an empty `.git` behind to keep an agent from making one.
// That is no repository, and the files next to it still sync.
export function isGitRepository(dirPath: string): boolean {
	const dotGit = join(dirPath, ".git");
	try {
		const stat = statSync(dotGit);
		if (stat.isFile()) return stat.size > 0;
		lstatSync(join(dotGit, "HEAD"));
		return true;
	} catch (error) {
		const code =
			error instanceof Error && "code" in error ? error.code : undefined;
		return code !== "ENOENT" && code !== "ENOTDIR";
	}
}

export function isInGitRepository(rootPath: string, relPath: string): boolean {
	let dir = rootPath;
	for (const segment of relPath.split("/")) {
		if (isGitRepository(dir)) return true;
		dir = join(dir, segment);
	}
	return isGitRepository(dir);
}

// What a pull may write. Manifests from before repositories stopped syncing
// list them file by file. Those files are left out where the repository exists
// here, and also where it does not: without `.git` they would come back as
// plain files that sync forever.
export function outsideGitRepositories<T extends { path: string }>(
	rootPath: string,
	entries: readonly T[],
): T[] {
	const listed = entries.flatMap(({ path }) => {
		const repository = /^(.+)\/\.git(?:\/HEAD)?$/i.exec(path)?.[1];
		return repository === undefined ? [] : [`${repository}/`];
	});
	return entries.filter(
		({ path }) =>
			!namesGitInternals(path) &&
			!listed.some((prefix) => path.startsWith(prefix)) &&
			!isInGitRepository(rootPath, path),
	);
}
