import type { Member } from "./events.ts";
import type { MemberId } from "./ids.ts";

const mentionPattern = /(?<![A-Za-z0-9_.+-])@([a-z0-9][a-z0-9_-]*)/gi;
const bqMarker = /^ {0,3}> ?/;
const listMarker = /^( {0,3}([-+*]|\d{1,9}[.)])(?:[ \t]{1,4}|$))/;
const thematicBreakRe =
	/^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const setextRe = /^ {0,3}(?:=+|-+)[ \t]*$/;
const atxRe = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const openFenceRe = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const closeFenceRe = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

type ContainerFrame = { kind: "bq" } | { kind: "list"; indent: number };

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

const blankFencedCode = (
	text: string,
): { masked: string; fenced: boolean[] } => {
	const out: string[] = [];
	const fenced: boolean[] = [];
	const containers: ContainerFrame[] = [];
	let open: { char: string; len: number; depth: number } | undefined;
	let inParagraph = false;
	let pos = 0;
	while (pos < text.length) {
		const nl = text.indexOf("\n", pos);
		const lineEnd = nl === -1 ? text.length : nl + 1;
		const rawLine = text.slice(pos, lineEnd);
		const line = rawLine.replace(/\r?\n$/, "");
		const prevDepth = containers.length;
		let rest = line;
		let matched = 0;
		while (matched < prevDepth) {
			const frame = containers[matched];
			if (frame === undefined) break;
			if (frame.kind === "bq") {
				const m = bqMarker.exec(rest);
				if (m === null) break;
				rest = rest.slice(m[0].length);
			} else if (rest.trim() !== "") {
				const dropped = dropCols(rest, frame.indent);
				if (dropped.cols < frame.indent) break;
				rest = dropped.rest;
			}
			matched += 1;
		}
		containers.length = matched;
		if (matched < prevDepth) inParagraph = false;
		let isFencedLine = false;
		if (open !== undefined) {
			if (matched < open.depth) {
				open = undefined;
			} else {
				isFencedLine = true;
				inParagraph = false;
				const close = closeFenceRe.exec(rest);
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
			for (;;) {
				const bqm = bqMarker.exec(rest);
				if (bqm !== null) {
					rest = rest.slice(bqm[0].length);
					containers.push({ kind: "bq" });
					inParagraph = false;
					continue;
				}
				if (
					thematicBreakRe.test(rest) ||
					(inParagraph && setextRe.test(rest))
				) {
					break;
				}
				const lm = listMarker.exec(rest);
				if (lm !== null) {
					const marker = lm[1] ?? "";
					const token = lm[2] ?? "";
					const after = rest.slice(marker.length);
					if (
						inParagraph &&
						(after.trim() === "" ||
							(token !== "-" &&
								token !== "+" &&
								token !== "*" &&
								token !== "1." &&
								token !== "1)"))
					) {
						break;
					}
					rest = after;
					const width = colWidth(marker);
					const indent =
						marker.endsWith(" ") || marker.endsWith("\t") ? width : width + 1;
					containers.push({ kind: "list", indent });
					inParagraph = false;
					continue;
				}
				break;
			}
			const m = openFenceRe.exec(rest);
			const marker = m?.[1];
			const info = m?.[2] ?? "";
			if (marker !== undefined && (marker[0] === "~" || !info.includes("`"))) {
				open = {
					char: marker[0] ?? "`",
					len: marker.length,
					depth: containers.length,
				};
				isFencedLine = true;
				inParagraph = false;
			} else if (
				rest.trim() === "" ||
				thematicBreakRe.test(rest) ||
				atxRe.test(rest) ||
				(inParagraph && setextRe.test(rest))
			) {
				inParagraph = false;
			} else {
				inParagraph = true;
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
