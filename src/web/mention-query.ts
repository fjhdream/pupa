import type { Member } from "../../packages/contract/src/events.ts";
import type { MemberId } from "../../packages/contract/src/ids.ts";

export type MentionQuery = { start: number; end: number; query: string };

const typedMention = /(?<![A-Za-z0-9_.+-])@([a-z0-9_-]*)$/i;
const handleRest = /^[a-z0-9_-]*/i;

export const mentionQueryAt = (
	text: string,
	caret: number,
): MentionQuery | null => {
	const match = typedMention.exec(text.slice(0, caret));
	if (match === null) return null;
	const rest = handleRest.exec(text.slice(caret))?.[0] ?? "";
	return {
		start: match.index,
		end: caret + rest.length,
		query: (match[1] ?? "").toLowerCase(),
	};
};

export type Dismissal = { start: number; query: string };

export const stillDismissed = (
	query: MentionQuery | null,
	dismissed: Dismissal | null,
) =>
	query !== null &&
	dismissed !== null &&
	query.start === dismissed.start &&
	query.query.startsWith(dismissed.query);

export const suggestMembers = (
	members: readonly Member[],
	query: string,
	self: MemberId | undefined,
): Member[] => {
	const matches = members.filter(
		(member) =>
			member.id !== self &&
			(member.handle.startsWith(query) ||
				member.displayName.toLowerCase().startsWith(query)),
	);
	return [
		...matches.filter((member) => member.kind === "agent"),
		...matches.filter((member) => member.kind === "human"),
	];
};

export const insertMention = (
	text: string,
	at: MentionQuery,
	handle: string,
): { text: string; caret: number } => {
	const before = `${text.slice(0, at.start)}@${handle} `;
	const after = text.slice(at.end).replace(/^ /, "");
	return { text: `${before}${after}`, caret: before.length };
};
