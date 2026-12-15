import {
	type AttachmentDescriptor,
	blockedDeliverySentence,
	firstBlockedDelivery,
} from "../../../../packages/contract/src/delivery-plan.ts";
import type { Member } from "../../../../packages/contract/src/events.ts";
import type { MachineId } from "../../../../packages/contract/src/ids.ts";
import {
	type AttachmentMediaType,
	machineAttachmentBlock,
} from "../../../../packages/contract/src/images.ts";
import { parseMentions } from "../../../../packages/contract/src/mentions.ts";
import {
	type Admission,
	blocksImageMention,
	blocksMention,
} from "../../../../packages/contract/src/programs.ts";
import type { Version } from "../../../../packages/contract/src/version.ts";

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

export const imageMentionBlock = (
	members: readonly Member[],
	body: string,
	admissions: ReadonlyMap<string, Admission>,
	contractOf: (machineId: MachineId) => Version | undefined,
	attachments: readonly (
		| AttachmentMediaType
		| AttachmentDescriptor
	)[] = defaultAttachmentMediaTypes,
): string | null => {
	const descriptors = toDescriptors(attachments);
	for (const id of parseMentions(body, members)) {
		const member = members.find((candidate) => candidate.id === id);
		if (member?.kind !== "agent") continue;
		const admission = admissions.get(id);
		if (admission !== undefined && blocksImageMention(admission)) {
			return admission.hint;
		}
		const blocked = firstBlockedDelivery({
			runner: member.agent.runner,
			model: member.agent.model,
			trigger: descriptors,
		});
		if (blocked !== undefined) {
			return blockedDeliverySentence(member.displayName, blocked);
		}
		if (member.agent.host.kind === "machine") {
			const machineBlocked = machineAttachmentBlock(
				contractOf(member.agent.host.machineId),
				member.agent.runner,
				descriptors,
				member.agent.host.machineName,
			);
			if (machineBlocked !== undefined) return machineBlocked;
		}
	}
	return null;
};
