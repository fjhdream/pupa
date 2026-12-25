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
	latestArtifactSeq,
	latestArtifacts,
	latestEdition,
	type RoomArtifactRecord,
	type RoomState,
} from "../../../../packages/contract/src/room.ts";
import type {
	AcceptArtifactRequest,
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
import type { Decision, Rejected } from "./decisions.ts";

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

export function acceptArtifact(
	state: RoomState,
	actor: Member,
	artifactId: ArtifactId,
	{
		note,
		expectedAcceptedArtifactId,
		expectedLatestArtifactId,
	}: AcceptArtifactRequest = {},
	policy: AcceptancePolicy = defaultAcceptancePolicy,
): Decision<ArtifactId> {
	const artifact = state.artifacts.get(artifactId);
	if (artifact === undefined) {
		return { ok: false, rejection: { kind: "artifact_not_found" } };
	}
	const strategy = resolveAcceptanceStrategy(actor, policy);
	if (strategy === undefined) {
		return {
			ok: false,
			rejection: { kind: "acceptance_forbidden", policy: policy.kind },
		};
	}

	const current =
		state.acceptedArtifacts.get(artifact.lineageKey)?.artifactId ?? null;
	if (
		(expectedAcceptedArtifactId !== undefined &&
			expectedAcceptedArtifactId !== current) ||
		(expectedLatestArtifactId !== undefined &&
			latestArtifacts(state).find(
				(item) => item.lineageKey === artifact.lineageKey,
			)?.id !== expectedLatestArtifactId)
	) {
		return { ok: false, rejection: { kind: "stale_acceptance" } };
	}
	const trimmedNote = note?.trim();
	return {
		ok: true,
		id: artifact.id,
		events: [
			{
				kind: "artifact.accepted",
				artifactId: artifact.id,
				lineageKey: artifact.lineageKey,
				acceptedBy: actor.id,
				strategy,
				...(trimmedNote === undefined || trimmedNote === ""
					? {}
					: { note: trimmedNote }),
			},
		],
	};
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
				...(trimmedSummary === undefined ? {} : { summary: trimmedSummary }),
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
	if (
		input.expectedLatestArtifactSeq !== undefined &&
		latestArtifactSeq(state) !== input.expectedLatestArtifactSeq
	) {
		return { ok: false, rejection: { kind: "stale_edition" } };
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
	const includedIds = new Set<ArtifactId>();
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
		includedIds.add(artifact.id);
	}

	const acceptEvents: EventBody[] = [];
	const seenAcceptedLineages = new Set<ArtifactName>();
	for (const target of input.acceptArtifacts ?? []) {
		const artifact = state.artifacts.get(target.artifactId);
		if (artifact === undefined || !includedIds.has(artifact.id)) {
			return {
				ok: false,
				rejection: {
					kind: "invalid_edition_artifacts",
					reason: "Accepted artifacts must be included in the edition.",
				},
			};
		}
		if (seenAcceptedLineages.has(artifact.lineageKey)) {
			return {
				ok: false,
				rejection: {
					kind: "invalid_edition_artifacts",
					reason:
						"An edition may accept at most one version per deliverable lineage.",
				},
			};
		}
		seenAcceptedLineages.add(artifact.lineageKey);
		const currentAccepted =
			state.acceptedArtifacts.get(artifact.lineageKey)?.artifactId ?? null;
		if (
			target.expectedAcceptedArtifactId !== undefined &&
			target.expectedAcceptedArtifactId !== currentAccepted
		) {
			return { ok: false, rejection: { kind: "stale_acceptance" } };
		}
		if (currentAccepted === artifact.id) continue;
		acceptEvents.push({
			kind: "artifact.accepted",
			artifactId: artifact.id,
			lineageKey: artifact.lineageKey,
			acceptedBy: actor.id,
			strategy,
		});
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
			...acceptEvents,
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
