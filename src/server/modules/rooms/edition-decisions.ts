import type {
	EditionSnapshot,
	EventBody,
	Member,
} from "../../../../packages/contract/src/events.ts";
import {
	type ArtifactId,
	type EditionId,
	newId,
} from "../../../../packages/contract/src/ids.ts";
import {
	effectiveReviewStatus,
	latestArtifacts,
	latestEdition,
	type RoomArtifactRecord,
	type RoomState,
} from "../../../../packages/contract/src/room.ts";
import type {
	CreateDeliverableRequest,
	FinalizeEditionRequest,
	ReopenDeliveryRequest,
	RequestReviewRequest,
} from "../../../../packages/contract/src/web-api.ts";
import {
	type AcceptancePolicy,
	type AcceptanceStrategy,
	type ArtifactName,
	defaultAcceptancePolicy,
	type RoomArtifact,
} from "../../../../packages/contract/src/workspaces.ts";
import type { Rejected } from "./decisions.ts";

export interface DeliverableRegistered {
	readonly ok: true;
	readonly id: ArtifactId;
	readonly artifact: RoomArtifact;
	readonly events: EventBody[];
}

export interface ReviewRequestedDecision {
	readonly ok: true;
	readonly events: EventBody[];
}

export interface EditionFinalizedDecision {
	readonly ok: true;
	readonly id: EditionId;
	readonly edition: EditionSnapshot;
	readonly events: EventBody[];
}

export interface DeliveryReopenedDecision {
	readonly ok: true;
	readonly events: EventBody[];
}

function resolveAcceptanceStrategy(
	actor: Member,
	policy: AcceptancePolicy,
): AcceptanceStrategy | undefined {
	if (actor.kind === "human") {
		return "manual";
	}
	if (policy.kind === "tiered") {
		return "auto-merge";
	}
	if (policy.kind === "lead-agent" && actor.id === policy.leadMemberId) {
		return "lead-agent";
	}
	return undefined;
}

export function registerDeliverable(
	state: RoomState,
	actor: Member,
	input: CreateDeliverableRequest,
): DeliverableRegistered {
	const lineageKey = input.lineageKey ?? input.name;
	let previous: RoomArtifactRecord | undefined;
	for (const candidate of state.artifacts.values()) {
		if (candidate.lineageKey !== lineageKey) {
			continue;
		}
		if (
			previous === undefined ||
			candidate.version > previous.version ||
			(candidate.version === previous.version && candidate.seq > previous.seq)
		) {
			previous = candidate;
		}
	}
	const trimmedSummary = input.summary?.trim();
	const artifact: RoomArtifact = {
		id: newId.artifact(),
		lineageKey,
		name: input.name,
		version: (previous?.version ?? 0) + 1,
		parentArtifactId: previous?.id ?? null,
		source: input.source,
		createdBy: actor.id,
		runId: null,
		workspaceId: null,
		...(trimmedSummary === undefined || trimmedSummary === ""
			? {}
			: { summary: trimmedSummary }),
	};
	return {
		ok: true,
		id: artifact.id,
		artifact,
		events: [{ kind: "artifact.published", artifact }],
	};
}

export function requestDeliveryReview(
	state: RoomState,
	actor: Member,
	input: RequestReviewRequest = {},
): ReviewRequestedDecision | Rejected {
	if (effectiveReviewStatus(state) === "final") {
		return { ok: false, rejection: { kind: "already_final" } };
	}
	const trimmedSummary = input.summary?.trim();
	return {
		ok: true,
		events: [
			{
				kind: "delivery.review_requested",
				requestedBy: actor.id,
				...(trimmedSummary === undefined || trimmedSummary === ""
					? {}
					: { summary: trimmedSummary }),
			},
		],
	};
}

export function finalizeEdition(
	state: RoomState,
	actor: Member,
	input: FinalizeEditionRequest,
	policy: AcceptancePolicy = defaultAcceptancePolicy,
): EditionFinalizedDecision | Rejected {
	const strategy = resolveAcceptanceStrategy(actor, policy);
	if (strategy === undefined) {
		return {
			ok: false,
			rejection: { kind: "acceptance_forbidden", policy: policy.kind },
		};
	}

	const currentEdition = latestEdition(state);
	const currentNumber = currentEdition?.number ?? 0;
	if (input.expectedEditionNumber !== currentNumber) {
		return { ok: false, rejection: { kind: "stale_edition" } };
	}
	if (state.deliveryReview.kind === "final") {
		return { ok: false, rejection: { kind: "already_final" } };
	}
	if (input.expectedLatestArtifactIds !== undefined) {
		const actualIds = latestArtifacts(state)
			.map((item) => item.id)
			.sort();
		const expectedIds = [...input.expectedLatestArtifactIds].sort();
		if (
			actualIds.length !== expectedIds.length ||
			actualIds.some((id, index) => id !== expectedIds[index])
		) {
			return { ok: false, rejection: { kind: "stale_edition" } };
		}
	}

	const seenLineages = new Set<ArtifactName>();
	for (const artifactId of input.artifactIds) {
		const artifact = state.artifacts.get(artifactId);
		if (artifact === undefined) {
			return {
				ok: false,
				rejection: {
					kind: "invalid_edition_artifacts",
					reason:
						"Every artifact included in an edition must belong to this delivery.",
				},
			};
		}
		if (seenLineages.has(artifact.lineageKey)) {
			return {
				ok: false,
				rejection: {
					kind: "invalid_edition_artifacts",
					reason:
						"An edition may include at most one version per deliverable lineage.",
				},
			};
		}
		seenLineages.add(artifact.lineageKey);
	}

	const edition: EditionSnapshot = {
		id: newId.edition(),
		number: currentNumber + 1,
		summary: input.summary.trim(),
		artifactIds: [...input.artifactIds],
		basedOnEditionId: currentEdition?.id ?? null,
	};
	return {
		ok: true,
		id: edition.id,
		edition,
		events: [
			{
				kind: "edition.finalized",
				edition,
				finalizedBy: actor.id,
				strategy,
			},
		],
	};
}

export function reopenDelivery(
	state: RoomState,
	actor: Member,
	input: ReopenDeliveryRequest,
	policy: AcceptancePolicy = defaultAcceptancePolicy,
): DeliveryReopenedDecision | Rejected {
	if (resolveAcceptanceStrategy(actor, policy) === undefined) {
		return {
			ok: false,
			rejection: { kind: "acceptance_forbidden", policy: policy.kind },
		};
	}
	if (
		state.deliveryReview.kind !== "final" ||
		state.deliveryReview.editionId !== input.fromEditionId
	) {
		return { ok: false, rejection: { kind: "stale_edition" } };
	}
	const trimmedReason = input.reason?.trim();
	return {
		ok: true,
		events: [
			{
				kind: "delivery.reopened",
				reopenedBy: actor.id,
				fromEditionId: input.fromEditionId,
				...(trimmedReason === undefined || trimmedReason === ""
					? {}
					: { reason: trimmedReason }),
			},
		],
	};
}
