import type { Member } from "../contract/events.ts";
import { parseMentions } from "../contract/mentions.ts";

export const firstMentionBlock = (
	body: string,
	members: readonly Member[],
	blocked: ReadonlyMap<string, { hint: string }>,
): string | null => {
	for (const id of parseMentions(body, members)) {
		const block = blocked.get(id);
		if (block !== undefined) return block.hint;
	}
	return null;
};
