import type { Member } from "./events.ts";
import type { MemberId } from "./ids.ts";

const mentionPattern = /(?<![A-Za-z0-9_.+-])@([a-z0-9][a-z0-9_-]*)/gi;

export const parseMentions = (
	body: string,
	members: readonly Member[],
): MemberId[] => {
	const byHandle = new Map<string, MemberId>(
		members.map((member) => [member.handle, member.id]),
	);
	const mentioned = new Set<MemberId>();
	for (const [, handle = ""] of body.matchAll(mentionPattern)) {
		const id = byHandle.get(handle.toLowerCase());
		if (id !== undefined) mentioned.add(id);
	}
	return [...mentioned];
};
