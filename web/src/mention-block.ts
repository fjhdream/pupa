import type { Member } from "@pupa/contract/events.ts";
import { imageSentences, seesImages } from "@pupa/contract/images.ts";
import { parseMentions } from "@pupa/contract/mentions.ts";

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

export const previewImageMentionBlock = (
	body: string,
	members: readonly Member[],
	blocked: ReadonlyMap<string, { hint: string }>,
): string | null => {
	for (const id of parseMentions(body, members)) {
		const known = blocked.get(id);
		if (known !== undefined) return known.hint;
		const member = members.find((candidate) => candidate.id === id);
		if (member?.kind === "agent" && member.agent.runner === "antigravity") {
			return imageSentences.antigravity;
		}
		if (member?.kind === "agent" && !seesImages(member.agent.model)) {
			return imageSentences.model(member.displayName);
		}
	}
	return null;
};
