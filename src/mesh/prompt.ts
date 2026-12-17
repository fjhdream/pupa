import { z } from "zod";
import {
	ContextPatch,
	contextLimits,
	type SharedContext,
} from "../../packages/contract/src/context.ts";
import {
	formatAssetTranscriptRef,
	roomChatAssets,
} from "../../packages/contract/src/delivery-plan.ts";
import type {
	AgentMember,
	Message,
	RunStep,
} from "../../packages/contract/src/events.ts";
import type { ArtifactId, MemberId } from "../../packages/contract/src/ids.ts";
import { imagesOf } from "../../packages/contract/src/images.ts";
import {
	latestArtifacts,
	type RoomArtifactRecord,
	type RoomState,
	workspaceOfMember,
} from "../../packages/contract/src/room.ts";
import type { Delivery } from "../../packages/contract/src/web-api.ts";
import { DeliverableDirective } from "../../packages/contract/src/workspaces.ts";
import {
	parseSyncDirective,
	resolveArtifactStagingPaths,
} from "../runtime/workspace.ts";

export interface MeshRunPrompt {
	readonly systemPrompt: string;
	readonly prompt: string;
}

export interface ParsedMeshReply {
	readonly body: string;
	readonly patches: readonly ContextPatch[];
	readonly deliverable: DeliverableDirective | null;
}

const contextFenceSchema = z.object({
	patches: z.array(ContextPatch).min(1).max(contextLimits.patches),
});

const transcriptLimit = 40;

function oneLine(value: string): string {
	return value
		.replaceAll("\\", "\\\\")
		.replaceAll("\r", "\\r")
		.replaceAll("\n", "\\n");
}

function listLines(items: readonly string[]): readonly string[] {
	return items.length === 0
		? ["- (none)"]
		: items.map((item) => `- ${oneLine(item)}`);
}

function formatAgreement(context: SharedContext): string {
	return [
		"Shared agreement (change only with a terminal ```pupa-context JSON fence):",
		`Goal: ${context.goal === "" ? "(none)" : oneLine(context.goal)}`,
		"Constraints:",
		...listLines(context.constraints),
		"Decisions:",
		...listLines(context.decisions),
		"Open questions:",
		...listLines(context.openQuestions),
		`Current focus: ${context.focus === "" ? "(none)" : oneLine(context.focus)}`,
	].join("\n");
}

function formatArtifactSummary(
	artifact: RoomArtifactRecord,
	stagePaths: ReadonlyMap<ArtifactId, string>,
	isFinal: boolean,
): string {
	const finalTag = isFinal ? ", accepted final" : "";
	const summary =
		artifact.summary !== undefined && artifact.summary !== ""
			? ` — ${oneLine(artifact.summary)}`
			: "";
	switch (artifact.source.kind) {
		case "file": {
			const stagePath = stagePaths.get(artifact.id) ?? artifact.name;
			return `- ${oneLine(artifact.name)} (v${artifact.version}, ${oneLine(artifact.source.mediaType)}, ${artifact.source.bytes} bytes${finalTag}) -> inbox/${oneLine(stagePath)}${summary}`;
		}
		case "code-ref":
			return `- ${oneLine(artifact.name)} (v${artifact.version}, code-ref ${oneLine(artifact.source.repo)}@${oneLine(artifact.source.ref)}${finalTag})${summary}`;
		case "check":
			return `- ${oneLine(artifact.name)} (v${artifact.version}, check ${artifact.source.status}: ${oneLine(artifact.source.command)}${finalTag})${summary}`;
		case "link":
			return `- ${oneLine(artifact.name)} (v${artifact.version}, link ${oneLine(artifact.source.url)}${finalTag})${summary}`;
		case "decision":
			return `- ${oneLine(artifact.name)} (v${artifact.version}, decision: ${oneLine(artifact.source.statement)}${finalTag})${summary}`;
		default: {
			const unreachable: never = artifact.source;
			return unreachable;
		}
	}
}

export function buildMeshRunPrompt(options: {
	readonly delivery: Delivery;
	readonly state: RoomState;
	readonly agent: AgentMember;
	readonly triggerMessage: Message;
}): MeshRunPrompt {
	const { delivery, state, agent, triggerMessage } = options;
	const membersById = new Map<MemberId, (typeof state.members)[number]>(
		state.members.map((member) => [member.id, member]),
	);
	const memberList = state.members
		.map((member) => {
			if (member.kind === "human") {
				return `- @${member.handle} (${oneLine(member.displayName)}, human)`;
			}
			const hostDesc =
				member.agent.host.kind === "machine"
					? `machine ${oneLine(member.agent.host.machineName)}`
					: "server";
			return `- @${member.handle} (${oneLine(member.displayName)}, agent ${member.agent.runner} on ${hostDesc})`;
		})
		.join("\n");

	const latest = latestArtifacts(state);
	const fileArtifacts = latest.filter((item) => item.source.kind === "file");
	const stagePaths = new Map<ArtifactId, string>(
		resolveArtifactStagingPaths(fileArtifacts).map((entry) => [
			entry.artifact.id,
			entry.stagePath,
		]),
	);
	const artifactsText =
		latest.length === 0
			? "- (none)"
			: latest
					.map((artifact) =>
						formatArtifactSummary(
							artifact,
							stagePaths,
							state.acceptedArtifacts.get(artifact.lineageKey)?.artifactId ===
								artifact.id,
						),
					)
					.join("\n");

	const recentMessages = state.items
		.filter(
			(
				item,
			): item is Extract<(typeof state.items)[number], { kind: "message" }> =>
				item.kind === "message",
		)
		.slice(-transcriptLimit);

	const chatAssets = roomChatAssets(state, new Set());
	const assetRefById = new Map<string, string>();
	for (const asset of chatAssets) {
		assetRefById.set(
			asset.id,
			formatAssetTranscriptRef(asset, { staged: true }),
		);
	}

	const transcript = recentMessages
		.map((item) => {
			const author = membersById.get(item.message.authorId);
			const authorLabel =
				author === undefined
					? item.message.authorId
					: `@${author.handle} (${oneLine(author.displayName)})`;
			const attachmentRefs = imagesOf(item.message)
				.map((img) => assetRefById.get(img.id) ?? img.name)
				.join(", ");
			const suffix =
				attachmentRefs === "" ? "" : `\n  [attachments: ${attachmentRefs}]`;
			return `[${item.at}] ${authorLabel}: ${item.message.body}${suffix}`;
		})
		.join("\n\n");

	const workspace = workspaceOfMember(state, agent.id);
	const workspaceNote =
		workspace === undefined
			? "Write deliverable files to outbox/ in your workspace."
			: `Workspace mode: ${workspace.backing.kind}, sync: ${workspace.syncMode}. Read shared room files from inbox/ and write deliverable files to outbox/.`;

	const systemPrompt = [
		`You are @${agent.handle} (${agent.displayName}), an agent collaborating inside a Pupa Tailscale mesh delivery room.`,
		`Delivery title: ${oneLine(delivery.title)}`,
		...(delivery.brief.trim() !== ""
			? [`Delivery brief: ${oneLine(delivery.brief)}`]
			: []),
		workspaceNote,
		"Participants in this delivery:",
		memberList,
		formatAgreement(state.context),
		"Latest room artifacts:",
		artifactsText,
		"Reply directly and concisely. Mention another member with @handle only when handing off work to them.",
	].join("\n\n");

	const triggerAuthor = membersById.get(triggerMessage.authorId);
	const triggerAuthorLabel =
		triggerAuthor === undefined
			? triggerMessage.authorId
			: `@${triggerAuthor.handle}`;

	const prompt = [
		"Recent room discussion:",
		transcript || "(no prior messages)",
		`Current request from ${triggerAuthorLabel}:`,
		triggerMessage.body,
	].join("\n\n");

	return { systemPrompt, prompt };
}

function stripCr(line: string): string {
	return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function readTerminalFence(
	text: string,
	expectedInfo: string,
): { readonly body: string; readonly payload: string } | undefined {
	const lines = text.split("\n");
	let end = lines.length - 1;
	while (end >= 0 && stripCr(lines[end] ?? "").trim() === "") {
		end -= 1;
	}
	if (end < 2) {
		return undefined;
	}
	const closingLine = stripCr(lines[end] ?? "").trim();
	if (!/^`{3,}$/.test(closingLine)) {
		return undefined;
	}
	for (let start = end - 1; start >= 0; start -= 1) {
		const candidate = stripCr(lines[start] ?? "").trim();
		if (candidate === `${closingLine}${expectedInfo}`) {
			const payload = lines
				.slice(start + 1, end)
				.join("\n")
				.trim();
			const body = lines.slice(0, start).join("\n").trim();
			return { body, payload };
		}
		if (/^`{3,}/.test(candidate)) {
			return undefined;
		}
	}
	return undefined;
}

export function parseMeshReplyControls(reply: string): ParsedMeshReply {
	let current = reply.trim();
	let patches: readonly ContextPatch[] = [];
	let deliverable: DeliverableDirective | null = null;

	for (let pass = 0; pass < 4; pass += 1) {
		let changed = false;
		const syncParsed = parseSyncDirective(current);
		if (syncParsed.directive !== null) {
			current = syncParsed.text.trim();
			changed = true;
		}
		if (deliverable === null) {
			const found = readTerminalFence(current, "pupa-deliverable");
			if (found !== undefined) {
				try {
					const parsed = DeliverableDirective.safeParse(
						JSON.parse(found.payload),
					);
					if (parsed.success) {
						deliverable = parsed.data;
						current = found.body;
						changed = true;
					}
				} catch (error) {
					void error;
				}
			}
		}
		if (patches.length === 0) {
			const found = readTerminalFence(current, "pupa-context");
			if (found !== undefined) {
				try {
					const parsed = contextFenceSchema.safeParse(
						JSON.parse(found.payload),
					);
					if (parsed.success) {
						patches = parsed.data.patches;
						current = found.body;
						changed = true;
					}
				} catch (error) {
					void error;
				}
			}
		}
		if (!changed) {
			break;
		}
	}

	return {
		body: current,
		patches,
		deliverable,
	};
}

export function isStepValid(step: RunStep): boolean {
	if (step.kind === "note") {
		return step.text.trim() !== "";
	}
	return true;
}
