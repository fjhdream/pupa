import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
} from "node:fs";
import { scrubText } from "../../../packages/contract/src/diagnostics/redact.ts";
import type { RedactionPolicy } from "../../../packages/contract/src/diagnostics/types.ts";

const LOG_PREFIX_RE =
	/^(\d{2}:\d{2}:\d{2}\.\d{3} (server|vite {2}) |\[([a-z0-9_-]+)\] )(.*)$/i;
const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/;
const PEM_END_RE = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/;
const ORPHAN_CLOSE_RE = /^\s*[}\]],?$/;

type ParsedLine = {
	readonly index: number;
	readonly stream: string;
	readonly prefix: string;
	readonly body: string;
};

const scanBracketDelta = (
	line: string,
): { delta: number; minDelta: number } => {
	let depth = 0;
	let minDelta = 0;
	let inStr = false;
	for (let i = 0; i < line.length; i += 1) {
		const ch = line.charCodeAt(i);
		if (inStr) {
			if (ch === 92) {
				i += 1;
				continue;
			}
			if (ch === 34) inStr = false;
			continue;
		}
		if (ch === 34) {
			inStr = true;
			continue;
		}
		if (ch === 123 || ch === 91) {
			depth += 1;
		} else if (ch === 125 || ch === 93) {
			depth -= 1;
			if (depth < minDelta) minDelta = depth;
		}
	}
	return { delta: depth, minDelta };
};

const dropLeadingOrphans = (
	entries: readonly ParsedLine[],
): readonly ParsedLine[] => {
	let dropUntil = 0;
	let inPem = false;
	for (let k = 0; k < entries.length; k += 1) {
		const body = entries[k]?.body ?? "";
		if (PEM_BEGIN_RE.test(body)) {
			inPem = true;
		}
		if (PEM_END_RE.test(body)) {
			if (!inPem) dropUntil = k + 1;
			inPem = false;
		}
	}

	let depth = 0;
	let minDepth = 0;
	let minLine = -1;
	for (let k = dropUntil; k < entries.length; k += 1) {
		const { delta, minDelta } = scanBracketDelta(entries[k]?.body ?? "");
		if (depth + minDelta < minDepth) {
			minDepth = depth + minDelta;
			minLine = k;
		}
		depth += delta;
	}
	if (minDepth < 0) {
		dropUntil = Math.max(dropUntil, minLine + 1);
	}

	while (dropUntil < entries.length) {
		const body = entries[dropUntil]?.body ?? "";
		if (/^\s+/.test(body) || ORPHAN_CLOSE_RE.test(body)) {
			dropUntil += 1;
		} else {
			break;
		}
	}

	return entries.slice(dropUntil);
};

export type ScrubLogTailOptions = {
	readonly maxLines: number;
	readonly policy?: RedactionPolicy;
	readonly truncatedLeading?: boolean;
};

export const scrubLogTailText = (
	rawText: string,
	options: ScrubLogTailOptions,
): string[] => {
	const lineCap = Math.max(0, Math.floor(options.maxLines));
	if (lineCap === 0) return [];

	const rawLines = rawText
		.split(/\r?\n/)
		.filter((line) => line.trim().length > 0);
	if (rawLines.length === 0) return [];

	const byStream = new Map<string, ParsedLine[]>();
	for (let index = 0; index < rawLines.length; index += 1) {
		const line = rawLines[index] ?? "";
		const m = LOG_PREFIX_RE.exec(line);
		const stream = m ? (m[2]?.trim() ?? m[3] ?? "raw").toLowerCase() : "raw";
		const prefix = m?.[1] ?? "";
		const body = m?.[4] ?? line;
		const bucket = byStream.get(stream);
		const parsed: ParsedLine = { index, stream, prefix, body };
		if (bucket === undefined) byStream.set(stream, [parsed]);
		else bucket.push(parsed);
	}

	const unboundedPolicy: RedactionPolicy = {
		identityMode: options.policy?.identityMode ?? "strict",
		...options.policy,
		maxStringChars: Number.POSITIVE_INFINITY,
	};

	const reconstructed: Array<{
		readonly index: number;
		readonly line: string;
	}> = [];
	for (const entries of byStream.values()) {
		const kept = options.truncatedLeading
			? dropLeadingOrphans(entries)
			: entries;
		if (kept.length === 0) continue;

		const scrubbedWhole = scrubText(
			kept.map((entry) => entry.body).join("\n"),
			unboundedPolicy,
		);
		const scrubbedLines = scrubbedWhole.split("\n");
		if (scrubbedLines.length === kept.length) {
			for (let k = 0; k < kept.length; k += 1) {
				const entry = kept[k];
				const lineText = scrubbedLines[k] ?? "";
				if (entry === undefined || lineText.trim().length === 0) continue;
				const combined = `${entry.prefix}${lineText}`;
				reconstructed.push({
					index: entry.index,
					line: scrubText(combined, options.policy),
				});
			}
		} else {
			for (let k = 0; k < scrubbedLines.length; k += 1) {
				const lineText = scrubbedLines[k] ?? "";
				if (lineText.trim().length === 0) continue;
				const entry = kept[Math.min(k, kept.length - 1)];
				if (entry === undefined) continue;
				const combined = `${entry.prefix}${lineText}`;
				reconstructed.push({
					index: entry.index,
					line: scrubText(combined, options.policy),
				});
			}
		}
	}

	reconstructed.sort((a, b) => a.index - b.index);
	return reconstructed.slice(-lineCap).map((item) => item.line);
};

export type ReadLogTailFileOptions = {
	readonly maxLines: number;
	readonly maxReadBytes: number;
	readonly policy?: RedactionPolicy;
	readonly rejectSymlink?: boolean;
};

export const readRedactedLogTailFile = (
	logPath: string | undefined,
	options: ReadLogTailFileOptions,
): string[] => {
	if (logPath === undefined || logPath === "") return [];
	const lineCap = Math.max(0, Math.floor(options.maxLines));
	if (lineCap === 0) return [];
	if (options.rejectSymlink) {
		const stat = lstatSync(logPath, { throwIfNoEntry: false });
		if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
			return [];
		}
	}
	let fd: number | undefined;
	try {
		const flags = options.rejectSymlink
			? constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
			: constants.O_RDONLY;
		fd = openSync(logPath, flags);
		const size = fstatSync(fd).size;
		if (size <= 0) return [];
		const toRead = Math.min(size, options.maxReadBytes);
		const start = size - toRead;
		const buffer = Buffer.allocUnsafe(toRead);
		let offset = 0;
		while (offset < toRead) {
			const read = readSync(
				fd,
				buffer,
				offset,
				toRead - offset,
				start + offset,
			);
			if (read <= 0) break;
			offset += read;
		}
		if (offset === 0) return [];
		let text = buffer.subarray(0, offset).toString("utf8");
		if (start > 0) {
			const firstNewline = text.indexOf("\n");
			if (firstNewline < 0) return [];
			text = text.slice(firstNewline + 1);
		}
		return scrubLogTailText(text, {
			maxLines: lineCap,
			policy: options.policy,
			truncatedLeading: start > 0,
		});
	} catch {
		return [];
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
	}
};
