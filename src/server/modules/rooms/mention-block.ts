import type { Member } from "../../../../packages/contract/src/events.ts";
import type { MachineId } from "../../../../packages/contract/src/ids.ts";
import {
	imageSentences,
	imagesSince,
	seesImages,
} from "../../../../packages/contract/src/images.ts";
import { parseMentions } from "../../../../packages/contract/src/mentions.ts";
import {
	type Admission,
	blocksImageMention,
	blocksMention,
} from "../../../../packages/contract/src/programs.ts";
import {
	compareVersions,
	type Version,
	version,
} from "../../../../packages/contract/src/version.ts";

const imagesAt = version(imagesSince);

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
): string | null => {
	for (const id of parseMentions(body, members)) {
		const member = members.find((candidate) => candidate.id === id);
		if (member?.kind !== "agent") continue;
		const admission = admissions.get(id);
		if (admission !== undefined && blocksImageMention(admission)) {
			return admission.hint;
		}
		if (member.agent.runner === "antigravity") {
			return imageSentences.antigravity;
		}
		if (!seesImages(member.agent.model)) {
			return imageSentences.model(member.displayName);
		}
		if (member.agent.host.kind === "machine") {
			const contract = contractOf(member.agent.host.machineId);
			if (contract === undefined || compareVersions(contract, imagesAt) < 0) {
				return imageSentences.machine(member.agent.host.machineName);
			}
		}
	}
	return null;
};
