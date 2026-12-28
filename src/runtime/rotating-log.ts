import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { createLogger, type Logger } from "./log.ts";

const defaultMaxBytes = 5 * 1024 * 1024;

export function createRotatingFileLogger(
	logPath: string,
	maxBytes = defaultMaxBytes,
): Logger {
	return createLogger((line) => {
		const entry = `${line}\n`;
		try {
			process.stderr.write(entry);
		} catch {
			// A closed terminal must not stop the program.
		}
		try {
			const size = statSync(logPath, { throwIfNoEntry: false })?.size;
			if (size === undefined) {
				mkdirSync(dirname(logPath), { recursive: true });
			} else if (size > 0 && size + Buffer.byteLength(entry) > maxBytes) {
				renameSync(logPath, `${logPath}.1`);
			}
			appendFileSync(logPath, entry);
		} catch {
			// Neither must a full disk.
		}
	});
}
