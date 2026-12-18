import {
	type AttachmentDescriptor,
	blockedDeliverySentence,
	firstBlockedDelivery,
} from "@pupa/contract/delivery-plan.ts";
import type { Member } from "@pupa/contract/events.ts";
import type { AttachmentMediaType } from "@pupa/contract/images.ts";
import { parseMentions } from "@pupa/contract/mentions.ts";
import { imageSentences } from "../../images.ts";

const defaultAttachmentMediaTypes: readonly AttachmentMediaType[] = [
	"image/png",
];

const toDescriptors = (
	attachments: readonly (AttachmentMediaType | AttachmentDescriptor)[],
): AttachmentDescriptor[] =>
	attachments.map((item, index) =>
		typeof item === "string"
			? { id: `att_${index}`, name: "file", mediaType: item, bytes: 1 }
			: item,
	);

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
	attachments: readonly (
		| AttachmentMediaType
		| AttachmentDescriptor
	)[] = defaultAttachmentMediaTypes,
): string | null => {
	const descriptors = toDescriptors(attachments);
	for (const id of parseMentions(body, members)) {
		const known = blocked.get(id);
		if (known !== undefined) return known.hint;
		const member = members.find((candidate) => candidate.id === id);
		if (member?.kind !== "agent") continue;
		const deliveryBlock = firstBlockedDelivery({
			runner: member.agent.runner,
			model: member.agent.model,
			trigger: descriptors,
		});
		if (deliveryBlock !== undefined) {
			return blockedDeliverySentence(
				member.displayName,
				deliveryBlock,
				imageSentences,
			);
		}
	}
	return null;
};
