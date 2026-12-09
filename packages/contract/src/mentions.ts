import type { Member } from "./events.ts";
import type { MemberId } from "./ids.ts";

const mentionPattern = /(?<![A-Za-z0-9_.+-])@([a-z0-9][a-z0-9_-]*)/gi;
const bqMarker = /^ {0,3}> ?/;
const listMarker = /^( {0,3}([-+*]|\d{1,9}[.)]))( *)(.*)$/;
const thematicBreakRe = /^ {0,3}(?:(?:- *){3,}|(?:\* *){3,}|(?:_ *){3,})$/;
const setextRe = /^ {0,3}(?:=+|-+) *$/;
const atxRe = /^ {0,3}#{1,6}(?: |$)/;
const openFenceRe = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const closeFenceRe = /^ {0,3}(`{3,}|~{3,}) *$/;

type ContainerFrame =
	| { kind: "bq" }
	| { kind: "list"; indent: number; empty: boolean };

const expandTabs = (line: string) => {
	if (!line.includes("\t")) return line;
	let out = "";
	let col = 0;
	for (const ch of line) {
		if (ch === "\t") {
			const n = 4 - (col % 4);
			out += " ".repeat(n);
			col += n;
		} else {
			out += ch;
			col += 1;
		}
	}
	return out;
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
		const line = expandTabs(rawLine.replace(/\r?\n$/, ""));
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
			} else if (rest.trim() === "") {
				if (frame.empty) break;
			} else {
				if (!rest.startsWith(" ".repeat(frame.indent))) break;
				rest = rest.slice(frame.indent);
				frame.empty = false;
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
				const bq = bqMarker.exec(rest);
				if (bq !== null) {
					rest = rest.slice(bq[0].length);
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
					const prefix = lm[1] ?? "";
					const token = lm[2] ?? "";
					const spaces = lm[3] ?? "";
					const after = lm[4] ?? "";
					if (spaces.length === 0 && after !== "") break;
					if (
						inParagraph &&
						(after === "" ||
							(token !== "-" &&
								token !== "+" &&
								token !== "*" &&
								token !== "1." &&
								token !== "1)"))
					) {
						break;
					}
					const indent =
						after === "" || spaces.length >= 5
							? prefix.length + 1
							: prefix.length + spaces.length;
					rest =
						after === ""
							? ""
							: spaces.length >= 5
								? spaces.slice(1) + after
								: after;
					containers.push({ kind: "list", indent, empty: after === "" });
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
			} else if (inParagraph || !/^ {4}/.test(rest)) {
				inParagraph = true;
			} else {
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
