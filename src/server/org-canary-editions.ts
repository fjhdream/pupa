import {
	type ArtifactId,
	type DeliveryId,
	newId,
} from "../../packages/contract/src/ids.ts";

export interface EditionCanaryTarget {
	readonly me: { readonly deliveryId: DeliveryId };
	readonly b: {
		readonly deliveryId: DeliveryId;
		readonly artifactId: ArtifactId;
	};
}

export function editionCanaryRecipes(ink: string) {
	return {
		createDeliverable: (s: EditionCanaryTarget) => [
			{
				params: { id: s.b.deliveryId },
				body: {
					name: "decision/c",
					source: { kind: "decision" as const, statement: ink },
				},
			},
		],
		requestReview: (s: EditionCanaryTarget) => [
			{ params: { id: s.b.deliveryId }, body: { summary: ink } },
		],
		finalizeEdition: (s: EditionCanaryTarget) => [
			{
				params: { id: s.b.deliveryId },
				body: {
					summary: ink,
					artifactIds: [s.b.artifactId],
					expectedEditionNumber: 0,
				},
			},
			{
				params: { id: s.me.deliveryId },
				body: {
					summary: ink,
					artifactIds: [s.b.artifactId],
					expectedEditionNumber: 0,
				},
			},
		],
		reopenDelivery: (s: EditionCanaryTarget) => [
			{
				params: { id: s.b.deliveryId },
				body: { fromEditionId: newId.edition() },
			},
		],
	};
}
