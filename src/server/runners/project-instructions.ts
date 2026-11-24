import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

const limitBytes = 64 * 1024;

const readPlainFile = (path: string): string | undefined => {
	let file: number;
	try {
		file = openSync(
			path,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
	} catch {
		return undefined;
	}
	try {
		const stat = fstatSync(file);
		if (!stat.isFile() || stat.nlink !== 1) return undefined;
		const buffer = Buffer.alloc(limitBytes);
		const length = readSync(file, buffer, 0, limitBytes, 0);
		return buffer.subarray(0, length).toString("utf8");
	} finally {
		closeSync(file);
	}
};

export const projectInstructions = (workspace: string): string | undefined => {
	const text = readPlainFile(join(workspace, "CLAUDE.md"))?.trim();
	return text === undefined || text === ""
		? undefined
		: `The project's CLAUDE.md, a file in your working directory, says:\n\n${text}`;
};
