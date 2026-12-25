import { fromMarkdown } from "mdast-util-from-markdown";
import type { Member } from "./events.ts";
import type { MemberId } from "./ids.ts";
import { nestsTooDeep } from "./markdown-depth.ts";

const mentionPattern = /(?<![A-Za-z0-9_.+-])@([a-z0-9][a-z0-9_-]*)/gi;

type MdNode = {
	type: string;
	children?: readonly unknown[];
	position?: { start?: { offset?: number }; end?: { offset?: number } };
};

export const blankCode = (text: string): string => {
	if (!/[`~ \t]/.test(text) || nestsTooDeep(text)) return text;
	const chars = text.split("");
	const walk = (node: MdNode): void => {
		if (node.type === "code" || node.type === "inlineCode") {
			const start = node.position?.start?.offset;
			const end = node.position?.end?.offset;
			if (start !== undefined && end !== undefined) {
				for (let i = start; i < end && i < chars.length; i += 1) {
					if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
				}
			}
			return;
		}
		if (Array.isArray(node.children)) {
			for (const child of node.children) {
				if (typeof child === "object" && child !== null && "type" in child) {
					walk(child as MdNode);
				}
			}
		}
	};
	// Neither emphasis nor the "!" of an image decides what is code, and both are
	// slow to match when they nest.
	const disable = { null: ["attention", "labelStartImage"] };
	walk(fromMarkdown(text, { extensions: [{ disable }] }));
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
			: [
					{
						start: match.index,
						end: match.index + written.length,
						member,
					},
				];
	});
};

export const findMentions = (
	text: string,
	members: readonly Member[],
): Mention[] =>
	text.includes("@") ? findMentionsInText(blankCode(text), members) : [];

export const parseMentions = (
	body: string,
	members: readonly Member[],
): MemberId[] => [
	...new Set(findMentions(body, members).map(({ member }) => member.id)),
];
