import type { Hono } from "hono";
import {
	CreateDeliverableRequest,
	type EditionResponse,
	FinalizeEditionRequest,
	ReopenDeliveryRequest,
	type ReopenDeliveryResponse,
	RequestReviewRequest,
	type ReviewRequestedResponse,
	type UploadedArtifact,
	webApi,
} from "../../../../../packages/contract/src/web-api.ts";
import { type Gate, mount, refuse, withBody } from "../../../http.ts";
import {
	finalizeEdition,
	registerDeliverable,
	reopenDelivery,
	requestDeliveryReview,
	type Seat,
} from "../../rooms/index.ts";

export function mountEditionRoutes(app: Hono, seated: Gate<[Seat]>): void {
	mount(
		app,
		webApi.createDeliverable,
		withBody(
			seated,
			CreateDeliverableRequest,
			async (c, body, { room, member }) => {
				const artifact = await room.transaction(async () => {
					const decision = registerDeliverable(room.state(), member, body);
					await room.append(decision.events);
					return decision.artifact;
				});
				return c.json({ artifact } satisfies UploadedArtifact, 201);
			},
		),
	);

	mount(
		app,
		webApi.requestReview,
		withBody(
			seated,
			RequestReviewRequest,
			async (c, body, { room, member }) => {
				const outcome = await room.transaction(async () => {
					const decision = requestDeliveryReview(room.state(), member, body);
					if (!decision.ok) {
						return decision;
					}
					await room.append(decision.events);
					return { ok: true as const };
				});
				if (!outcome.ok) {
					return refuse(c, outcome.rejection);
				}
				return c.json(
					{ status: "review" } satisfies ReviewRequestedResponse,
					200,
				);
			},
		),
	);

	mount(
		app,
		webApi.finalizeEdition,
		withBody(
			seated,
			FinalizeEditionRequest,
			async (c, body, { room, member }) => {
				const outcome = await room.transaction(async () => {
					const decision = finalizeEdition(room.state(), member, body);
					if (!decision.ok) {
						return decision;
					}
					const appended = await room.append(decision.events);
					const finalized = appended.find(
						(event) => event.kind === "edition.finalized",
					);
					if (finalized?.kind !== "edition.finalized") {
						return {
							ok: false as const,
							rejection: { kind: "stale_edition" as const },
						};
					}
					return {
						ok: true as const,
						edition: {
							...finalized.edition,
							finalizedBy: finalized.finalizedBy,
							finalizedAt: finalized.at,
							seq: finalized.seq,
						},
					};
				});
				if (!outcome.ok) {
					return refuse(c, outcome.rejection);
				}
				return c.json(
					{ edition: outcome.edition } satisfies EditionResponse,
					201,
				);
			},
		),
	);

	mount(
		app,
		webApi.reopenDelivery,
		withBody(
			seated,
			ReopenDeliveryRequest,
			async (c, body, { room, member }) => {
				const outcome = await room.transaction(async () => {
					const decision = reopenDelivery(room.state(), member, body);
					if (!decision.ok) {
						return decision;
					}
					await room.append(decision.events);
					return { ok: true as const };
				});
				if (!outcome.ok) {
					return refuse(c, outcome.rejection);
				}
				return c.json(
					{ status: "review" } satisfies ReopenDeliveryResponse,
					200,
				);
			},
		),
	);
}
