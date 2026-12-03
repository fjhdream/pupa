import { realpathSync, statSync } from "node:fs";
import { posix, win32 } from "node:path";

// A working directory is an absolute path of a directory. The server and the
// member's computer can be different operating systems, so a path is absolute
// when either of them would treat it that way. `C:\work` is absolute on
// Windows and not on Linux; `/Users/ada/app` is absolute on both.
export const maxWorkspacePathLength = 4096;

export const looksAbsolute = (requested: string) =>
	requested.length > 0 &&
	requested.length <= maxWorkspacePathLength &&
	!requested.includes("\0") &&
	(posix.isAbsolute(requested) || win32.isAbsolute(requested));

export type DirectoryLook =
	| { kind: "directory"; path: string }
	| { kind: "missing" }
	| { kind: "not-directory" }
	| { kind: "not-absolute" };

// What this process can see. `missing` includes a path that is not here and a
// path this process is not allowed to read. The caller can ask another
// computer. A path this process can see, that is not a directory, is final.
export const lookUpDirectory = (requested: string): DirectoryLook => {
	if (!looksAbsolute(requested)) return { kind: "not-absolute" };
	try {
		const real = realpathSync.native(requested);
		return statSync(real).isDirectory()
			? { kind: "directory", path: real }
			: { kind: "not-directory" };
	} catch (error) {
		const code =
			error instanceof Error && "code" in error
				? (error as NodeJS.ErrnoException).code
				: undefined;
		return code === "ENOTDIR" ? { kind: "not-directory" } : { kind: "missing" };
	}
};

// The answer a machine gives when this computer is asked about a path.
export const directoryReport = (
	requested: string,
): { found: true; path: string } | { found: false; path: null } => {
	const looked = lookUpDirectory(requested);
	return looked.kind === "directory"
		? { found: true, path: looked.path }
		: { found: false, path: null };
};

// A path a connected computer claims is a directory. When this process can see
// it, the stored path is the one here. When it cannot, the computer's own
// absolute path is kept so an agent on that computer can use it.
export const acceptReportedDirectory = (
	reported: string,
): string | undefined => {
	if (!looksAbsolute(reported)) return undefined;
	const looked = lookUpDirectory(reported);
	if (looked.kind === "directory") return looked.path;
	return looked.kind === "missing" ? reported : undefined;
};
