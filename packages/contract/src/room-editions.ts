import type { TimelineEvent } from "./events.ts";
import type { RoomState } from "./room-types.ts";

export type EditionEvent = Extract<
	TimelineEvent,
	{
		kind:
			| "artifact.published"
			| "artifact.accepted"
			| "delivery.review_requested"
			| "edition.finalized"
			| "delivery.reopened";
	}
>;

export function reduceEditions(
	state: RoomState,
	event: EditionEvent,
): Partial<RoomState> {
	const { items, deliveryReview } = state;
	const { seq, at } = event;
	switch (event.kind) {
		case "artifact.published":
			return {
				items: [
					...items,
					{ kind: "artifact", seq, at, artifactId: event.artifact.id },
				],
				artifacts: new Map(state.artifacts).set(event.artifact.id, {
					...event.artifact,
					publishedAt: at,
					seq,
				}),
				deliveryReview:
					deliveryReview.kind === "review"
						? deliveryReview
						: { kind: "review", sinceSeq: seq },
			};
		case "artifact.accepted":
			return {
				items: [
					...items,
					{
						kind: "acceptance",
						seq,
						at,
						artifactId: event.artifactId,
						acceptedBy: event.acceptedBy,
						previousId:
							state.acceptedArtifacts.get(event.lineageKey)?.artifactId ?? null,
					},
				],
				acceptedArtifacts: new Map(state.acceptedArtifacts).set(
					event.lineageKey,
					{
						artifactId: event.artifactId,
						lineageKey: event.lineageKey,
						acceptedBy: event.acceptedBy,
						acceptedAt: at,
						strategy: event.strategy,
						...(event.note === undefined ? {} : { note: event.note }),
					},
				),
			};
		case "delivery.review_requested":
			return {
				hasEditionLifecycle: true,
				deliveryReview:
					deliveryReview.kind === "final"
						? deliveryReview
						: {
								kind: "review",
								sinceSeq: seq,
								requestedBy: event.requestedBy,
								...(event.summary === undefined
									? {}
									: { summary: event.summary }),
							},
			};
		case "edition.finalized":
			return {
				hasEditionLifecycle: true,
				items: [
					...items,
					{ kind: "edition", seq, at, editionId: event.edition.id },
				],
				editions: new Map(state.editions).set(event.edition.id, {
					...event.edition,
					finalizedBy: event.finalizedBy,
					finalizedAt: at,
					seq,
				}),
				deliveryReview: { kind: "final", editionId: event.edition.id },
			};
		case "delivery.reopened":
			return {
				hasEditionLifecycle: true,
				items: [
					...items,
					{
						kind: "reopened",
						seq,
						at,
						reopenedBy: event.reopenedBy,
						fromEditionId: event.fromEditionId,
						...(event.reason === undefined ? {} : { reason: event.reason }),
					},
				],
				deliveryReview: { kind: "review", sinceSeq: seq },
			};
		default: {
			const _exhaustive: never = event;
			return _exhaustive;
		}
	}
}
