import type { CheckDraft } from "../../../../packages/contract/src/checks.ts";
import { readCheckProposal } from "../../../../packages/contract/src/checks.ts";
import type { ContextPatch } from "../../../../packages/contract/src/context.ts";
import type { EventBody } from "../../../../packages/contract/src/events.ts";
import { readHandoffFence } from "../../../../packages/contract/src/handoff.ts";
import {
	type ArtifactId,
	newId,
} from "../../../../packages/contract/src/ids.ts";
import {
	effectiveReviewStatus,
	type RoomState,
	type Run,
} from "../../../../packages/contract/src/room.ts";
import {
	type ArtifactName,
	DeliverableDirective,
	type RoomArtifact,
} from "../../../../packages/contract/src/workspaces.ts";
import { parseSyncDirective } from "../../../runtime/workspace.ts";
import { readContextReply } from "./context-reply.ts";

export interface DeliverableReplyResult {
	readonly body: string;
	readonly directive: DeliverableDirective | null;
}

export interface ParsedReplyControls {
	readonly body: string;
	readonly patches: ContextPatch[];
	readonly deliverable: DeliverableDirective | null;
	// The handle a pupa-handoff fence names, if the reply ends with one.
	readonly handoff: string | null;
	// What a pupa-check fence proposes as this delivery's acceptance.
	readonly checks: CheckDraft[];
}

export interface DeliverableRunEvents {
	readonly events: EventBody[];
	readonly publishedCount: number;
	readonly requestedReview: boolean;
}

function stripCr(line: string): string {
	return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function openFence(line: string): string | undefined {
	const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(stripCr(line));
	if (match === null) {
		return undefined;
	}
	const marker = match[2] ?? "";
	const info = match[3] ?? "";
	if (marker.startsWith("`") && info.includes("`")) {
		return undefined;
	}
	return marker;
}

function fenceInfo(line: string, marker: string): string {
	const plain = stripCr(line);
	return plain.slice(plain.indexOf(marker) + marker.length).trim();
}

function closesFence(line: string, marker: string): boolean {
	const char = marker[0] ?? "";
	return new RegExp(`^ {0,3}${char}{${marker.length},}[ \\t]*$`).test(
		stripCr(line),
	);
}

function readFence(
	lines: readonly string[],
	start: number,
	marker: string,
): { closed: boolean; end: number } {
	let index = start + 1;
	while (index < lines.length && !closesFence(lines[index] ?? "", marker)) {
		index += 1;
	}
	const closed = index < lines.length;
	return { closed, end: closed ? index + 1 : lines.length };
}

const deliverableDirectiveKeys = new Set<string>([
	"deliverables",
	"requestReview",
]);

function parseDeliverablePayload(
	json: string,
): DeliverableDirective | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(json.trim());
	} catch {
		return undefined;
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		return undefined;
	}
	const keys = Object.keys(parsed);
	if (
		keys.length === 0 ||
		!keys.every((key) => deliverableDirectiveKeys.has(key))
	) {
		return undefined;
	}
	const result = DeliverableDirective.safeParse(parsed);
	return result.success ? result.data : undefined;
}

export function readDeliverableReply(reply: string): DeliverableReplyResult {
	const lines = reply.split("\n");
	const kept: string[] = [];
	let directive: DeliverableDirective | null = null;
	let removed = false;
	let index = 0;
	while (index < lines.length) {
		const line = lines[index] ?? "";
		const marker = openFence(line);
		if (marker === undefined) {
			kept.push(line);
			index += 1;
			continue;
		}
		const block = readFence(lines, index, marker);
		const info = fenceInfo(line, marker);
		const terminal = lines.slice(block.end).every((rest) => rest.trim() === "");
		const found =
			marker === "```" &&
			info === "pupa-deliverable" &&
			block.closed &&
			terminal
				? parseDeliverablePayload(
						lines.slice(index + 1, block.end - 1).join("\n"),
					)
				: undefined;
		if (found !== undefined) {
			directive = found;
			removed = true;
		} else {
			kept.push(...lines.slice(index, block.end));
		}
		index = block.end;
	}
	return {
		body: removed ? kept.join("\n").trim() : reply,
		directive,
	};
}

export function parseReplyControlFences(reply: string): ParsedReplyControls {
	let current = reply;
	let patches: ContextPatch[] = [];
	let deliverable: DeliverableDirective | null = null;
	let handoff: string | null = null;
	let checks: CheckDraft[] = [];
	let strippedSync = false;

	for (let pass = 0; pass < 6; pass += 1) {
		let changed = false;
		if (deliverable === null) {
			const nextDeliverable = readDeliverableReply(current);
			if (nextDeliverable.directive !== null) {
				deliverable = nextDeliverable.directive;
				current = nextDeliverable.body;
				changed = true;
			}
		}
		if (!strippedSync) {
			const nextSync = parseSyncDirective(current);
			if (nextSync.directive !== null) {
				strippedSync = true;
				current = nextSync.text;
				changed = true;
			}
		}
		if (patches.length === 0) {
			const nextContext = readContextReply(current);
			if (nextContext.patches.length > 0) {
				patches = nextContext.patches;
				current = nextContext.body;
				changed = true;
			}
		}
		if (handoff === null) {
			const nextHandoff = readHandoffFence(current);
			if (nextHandoff !== undefined) {
				handoff = nextHandoff.handle;
				current = nextHandoff.body;
				changed = true;
			}
		}
		if (checks.length === 0) {
			const nextChecks = readCheckProposal(current);
			if (nextChecks.checks.length > 0) {
				checks = nextChecks.checks;
				current = nextChecks.body;
				changed = true;
			}
		}
		if (!changed) {
			break;
		}
	}

	return {
		body: current.trim(),
		patches,
		deliverable,
		handoff,
		checks,
	};
}

export function buildDeliverableRunEvents(
	state: RoomState,
	run: Pick<Run, "id" | "agentId">,
	directive: DeliverableDirective | null,
): DeliverableRunEvents {
	if (directive === null) {
		return { events: [], publishedCount: 0, requestedReview: false };
	}
	const latestByLineage = new Map<
		ArtifactName,
		{ id: ArtifactId; version: number; seq: number }
	>();
	for (const artifact of state.artifacts.values()) {
		const previous = latestByLineage.get(artifact.lineageKey);
		if (
			previous === undefined ||
			artifact.version > previous.version ||
			(artifact.version === previous.version && artifact.seq > previous.seq)
		) {
			latestByLineage.set(artifact.lineageKey, {
				id: artifact.id,
				version: artifact.version,
				seq: artifact.seq,
			});
		}
	}
	const events: EventBody[] = [];
	let publishedCount = 0;
	for (const item of directive.deliverables) {
		const previous = latestByLineage.get(item.lineageKey);
		const trimmedSummary = item.summary?.trim();
		const artifact: RoomArtifact = {
			id: newId.artifact(),
			lineageKey: item.lineageKey,
			name: item.name,
			version: (previous?.version ?? 0) + 1,
			parentArtifactId: previous?.id ?? null,
			source: item.source,
			createdBy: run.agentId,
			runId: run.id,
			workspaceId: null,
			...(trimmedSummary === undefined || trimmedSummary === ""
				? {}
				: { summary: trimmedSummary }),
		};
		latestByLineage.set(item.lineageKey, {
			id: artifact.id,
			version: artifact.version,
			seq: (previous?.seq ?? 0) + 1,
		});
		events.push({ kind: "artifact.published", artifact });
		publishedCount += 1;
	}
	let requestedReview = false;
	if (
		directive.requestReview === true &&
		(publishedCount > 0 || effectiveReviewStatus(state) !== "final")
	) {
		events.push({
			kind: "delivery.review_requested",
			requestedBy: run.agentId,
		});
		requestedReview = true;
	}
	return { events, publishedCount, requestedReview };
}

export function resolveRepliedBody(input: {
	readonly body: string;
	readonly contextChanged: boolean;
	readonly contextAccepted: boolean;
	readonly contextRejectedOrDrifted: boolean;
	readonly deliverables: DeliverableRunEvents;
	readonly proposedChecks: number;
}): string {
	let body = input.body;
	if (body === "" && input.contextChanged) {
		body = "我更新了房间里的约定。";
	}
	if (input.contextRejectedOrDrifted) {
		const notice = "这次没有改约定。";
		body = body === "" ? notice : `${body}\n\n${notice}`;
	} else if (body === "" && input.contextAccepted) {
		body = "没有要改的约定。";
	}
	if (body === "" && input.deliverables.publishedCount > 0) {
		body = "我登记了本次交付物。";
	} else if (body === "" && input.deliverables.requestedReview) {
		body = "我发起了交付确认。";
	} else if (body === "" && input.proposedChecks > 0) {
		body = "我提了这次交付的验收标准，等你确认。";
	}
	return body;
}
