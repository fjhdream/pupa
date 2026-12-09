import type { Member } from "./events.ts";
import type { MemberId } from "./ids.ts";

const mentionPattern = /(?<![A-Za-z0-9_.+-])@([a-z0-9][a-z0-9_-]*)/gi;
const bqMarker = /^ {0,3}> ?/;
const listMarker = /^( {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$))/;
const openFenceRe = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const closeFenceRe = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

const colWidth = (text: string, startCol = 0) => {
	let col = startCol;
	for (const ch of text) col += ch === "\t" ? 4 - (col % 4) : 1;
	return col - startCol;
};

const dropCols = (text: string, maxCols: number) => {
	let i = 0;
	let col = 0;
	while (i < text.length && col < maxCols) {
		const ch = text[i];
		if (ch === " ") col += 1;
		else if (ch === "\t") col += 4 - (col % 4);
		else break;
		i += 1;
	}
	return { rest: text.slice(i), cols: col };
};

const stripBlockquotes = (line: string, limit: number) => {
	let bq = 0;
	let rest = line;
	while (bq < limit) {
		const m = bqMarker.exec(rest);
		if (m === null) break;
		rest = rest.slice(m[0].length);
		bq += 1;
	}
	return { bq, rest };
};

const blankFencedCode = (
	text: string,
): { masked: string; fenced: boolean[] } => {
	const out: string[] = [];
	const fenced: boolean[] = [];
	let open:
		| { char: string; len: number; bq: number; indent: number }
		| undefined;
	let listBq = 0;
	let listIndent = 0;
	let pos = 0;
	while (pos < text.length) {
		const nl = text.indexOf("\n", pos);
		const lineEnd = nl === -1 ? text.length : nl + 1;
		const rawLine = text.slice(pos, lineEnd);
		const line = rawLine.replace(/\r?\n$/, "");
		let isFencedLine = false;
		if (open !== undefined) {
			const { bq, rest } = stripBlockquotes(line, open.bq);
			const blank = rest.trim() === "";
			const dropped = dropCols(rest, open.indent);
			if (bq < open.bq || (!blank && dropped.cols < open.indent)) {
				open = undefined;
			} else {
				isFencedLine = true;
				const close = closeFenceRe.exec(dropped.rest);
				const marker = close?.[1];
				if (
					marker !== undefined &&
					marker[0] === open.char &&
					marker.length >= open.len
				) {
					open = undefined;
				}
			}
		}
		if (!isFencedLine) {
			let bq = 0;
			let indent = 0;
			let rest = line;
			let sawList = false;
			for (;;) {
				const bqm = bqMarker.exec(rest);
				if (bqm !== null) {
					rest = rest.slice(bqm[0].length);
					bq += 1;
					indent = 0;
					continue;
				}
				const lm = listMarker.exec(rest);
				if (lm !== null) {
					const marker = lm[1] ?? "";
					rest = rest.slice(marker.length);
					indent += colWidth(marker, indent);
					sawList = true;
					continue;
				}
				break;
			}
			let candidate = rest;
			if (sawList) {
				listBq = bq;
				listIndent = indent;
			} else if (rest.trim() !== "") {
				if (bq === listBq && listIndent > 0) {
					const dropped = dropCols(rest, listIndent);
					if (dropped.cols >= listIndent) {
						indent = listIndent;
						candidate = dropped.rest;
					} else {
						listIndent = 0;
					}
				} else {
					listIndent = 0;
				}
			}
			const m = openFenceRe.exec(candidate);
			const marker = m?.[1];
			const info = m?.[2] ?? "";
			if (marker !== undefined && (marker[0] === "~" || !info.includes("`"))) {
				open = {
					char: marker[0] ?? "`",
					len: marker.length,
					bq,
					indent,
				};
				isFencedLine = true;
			}
		}
		out.push(isFencedLine ? rawLine.replace(/[^\r\n]/g, " ") : rawLine);
		for (let i = pos; i < lineEnd; i += 1) fenced.push(isFencedLine);
		pos = lineEnd;
	}
	return { masked: out.join(""), fenced };
};

const isEscaped = (text: string, index: number) => {
	let slashes = 0;
	for (let k = index - 1; k >= 0 && text[k] === "\\"; k -= 1) slashes += 1;
	return slashes % 2 === 1;
};

const blankCode = (text: string): string => {
	const { masked, fenced } = blankFencedCode(text);
	const chars = masked.split("");
	let i = 0;
	while (i < masked.length) {
		if (fenced[i] || masked[i] !== "`" || isEscaped(masked, i)) {
			i += 1;
			continue;
		}
		let runEnd = i;
		while (
			runEnd < masked.length &&
			!fenced[runEnd] &&
			masked[runEnd] === "`"
		) {
			runEnd += 1;
		}
		const len = runEnd - i;
		let j = runEnd;
		let matchedEnd = -1;
		while (j < masked.length && !fenced[j]) {
			if (masked[j] !== "`") {
				j += 1;
				continue;
			}
			let closeEnd = j;
			while (
				closeEnd < masked.length &&
				!fenced[closeEnd] &&
				masked[closeEnd] === "`"
			) {
				closeEnd += 1;
			}
			if (closeEnd - j === len) {
				if (!/\r?\n[ \t]*\r?\n/.test(masked.slice(runEnd, j))) {
					matchedEnd = closeEnd;
				}
				break;
			}
			j = closeEnd;
		}
		if (matchedEnd !== -1) {
			for (let k = i; k < matchedEnd; k += 1) {
				if (masked[k] !== "\n" && masked[k] !== "\r") chars[k] = " ";
			}
			i = matchedEnd;
		} else {
			i = runEnd;
		}
	}
	return chars.join("");
};

export type Mention = { start: number; end: number; member: Member };

export const findMentionsInText = (
	text: string,
	members: readonly Member[],
): Mention[] => {
	const byHandle = new Map<string, Member>(
		members.map((member) => [member.handle, member]),
	);
	return [...text.matchAll(mentionPattern)].flatMap((match) => {
		const [written, handle = ""] = match;
		const member = byHandle.get(handle.toLowerCase());
		return member === undefined
			? []
			: [{ start: match.index, end: match.index + written.length, member }];
	});
};

export const findMentions = (
	text: string,
	members: readonly Member[],
): Mention[] => findMentionsInText(blankCode(text), members);

export const parseMentions = (
	body: string,
	members: readonly Member[],
): MemberId[] => [
	...new Set(findMentions(body, members).map(({ member }) => member.id)),
];
