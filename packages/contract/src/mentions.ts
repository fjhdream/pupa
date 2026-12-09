import type { Member } from "./events.ts";
import type { MemberId } from "./ids.ts";

const mentionPattern = /(?<![A-Za-z0-9_.+-])@([a-z0-9][a-z0-9_-]*)/gi;

const blankPreservingNewlines = (text: string) => text.replace(/[^\r\n]/g, " ");

const blankFencedCode = (
	text: string,
): { masked: string; fenced: boolean[] } => {
	const out: string[] = [];
	const fenced: boolean[] = [];
	let open: { char: "`" | "~"; len: number } | undefined;
	let pos = 0;
	while (pos < text.length) {
		const nl = text.indexOf("\n", pos);
		const lineEnd = nl === -1 ? text.length : nl + 1;
		const rawLine = text.slice(pos, lineEnd);
		const line = rawLine.replace(/\r?\n$/, "");
		let isFencedLine = false;
		if (open === undefined) {
			const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
			const marker = match?.[1];
			const info = match?.[2] ?? "";
			if (marker !== undefined && (marker[0] === "~" || !info.includes("`"))) {
				open = { char: marker[0] as "`" | "~", len: marker.length };
				isFencedLine = true;
			}
		} else {
			isFencedLine = true;
			const close = new RegExp(`^ {0,3}${open.char}{${open.len},}[ \\t]*$`);
			if (close.test(line)) open = undefined;
		}
		out.push(isFencedLine ? blankPreservingNewlines(rawLine) : rawLine);
		for (let i = pos; i < lineEnd; i += 1) fenced.push(isFencedLine);
		pos = lineEnd;
	}
	return { masked: out.join(""), fenced };
};

const isBlankLineBetween = (
	text: string,
	from: number,
	to: number,
	fenced: readonly boolean[],
): boolean => {
	for (let i = from; i < to; i += 1) {
		if (fenced[i]) return true;
	}
	return /\r?\n[ \t]*\r?\n/.test(text.slice(from, to));
};

const blankCode = (text: string): string => {
	const { masked, fenced } = blankFencedCode(text);
	const chars = masked.split("");
	let i = 0;
	while (i < masked.length) {
		if (fenced[i] || masked[i] !== "`") {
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
		while (j < masked.length) {
			if (fenced[j]) break;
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
				if (!isBlankLineBetween(masked, runEnd, j, fenced)) {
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

export const findMentions = (
	text: string,
	members: readonly Member[],
): Mention[] => {
	const byHandle = new Map<string, Member>(
		members.map((member) => [member.handle, member]),
	);
	return [...blankCode(text).matchAll(mentionPattern)].flatMap((match) => {
		const [written, handle = ""] = match;
		const member = byHandle.get(handle.toLowerCase());
		return member === undefined
			? []
			: [{ start: match.index, end: match.index + written.length, member }];
	});
};

export const parseMentions = (
	body: string,
	members: readonly Member[],
): MemberId[] => [
	...new Set(findMentions(body, members).map(({ member }) => member.id)),
];
