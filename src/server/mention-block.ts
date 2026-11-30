import type { Member } from "../../packages/contract/src/events.ts";
import type { MachineId } from "../../packages/contract/src/ids.ts";
import {
	imageContract,
	imageSentences,
	seesImages,
} from "../../packages/contract/src/images.ts";
import { parseMentions } from "../../packages/contract/src/mentions.ts";
import {
	type Admission,
	blocksMention,
} from "../../packages/contract/src/programs.ts";
import {
	compareVersions,
	type Version,
	version,
} from "../../packages/contract/src/version.ts";

const imagesAt = version(imageContract);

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

// An image post refuses every mentioned agent that cannot take the images,
// including one that text could still mention during the grace period.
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
		if (admission !== undefined && admission.kind !== "ready") {
			return admission.hint;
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
