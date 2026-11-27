import type { Member } from "./events.ts";
import type { MemberId } from "./ids.ts";

const mentionPattern = /(?<![A-Za-z0-9_.+-])@([a-z0-9][a-z0-9_-]*)/gi;
const codePattern = /(`+)[\s\S]*?\1(?!`)/g;

const blankCode = (text: string) =>
	text.replace(codePattern, (code) => " ".repeat(code.length));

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
