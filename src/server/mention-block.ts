import type { Member } from "../../packages/contract/src/events.ts";
import { parseMentions } from "../../packages/contract/src/mentions.ts";
import {
	type Admission,
	blocksMention,
} from "../../packages/contract/src/programs.ts";

export const mentionBlock = (
	members: readonly Member[],
	body: string,
	admissions: ReadonlyMap<string, Admission>,
): string | null => {
	for (const id of parseMentions(body, members)) {
		const admission = admissions.get(id);
		if (admission !== undefined && blocksMention(admission)) {
			return admission.hint;
		}
	}
	return null;
};
