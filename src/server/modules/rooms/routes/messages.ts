import type { Context, Hono } from "hono";
import type { z } from "zod";
import type { Member } from "../../../../../packages/contract/src/events.ts";
import {
	type ImageId,
	type MessageId,
	newId,
} from "../../../../../packages/contract/src/ids.ts";
import type { MessageImage } from "../../../../../packages/contract/src/images.ts";
import {
	PostMessageRequest,
	type PostMessageResponse,
	webApi,
} from "../../../../../packages/contract/src/web-api.ts";
import {
	fail,
	type Gate,
	mount,
	notFound,
	refuse,
	withBody,
} from "../../../http.ts";
import { type ObjectStore, promoteCommittedClaim } from "../../images/index.ts";
import type { DurableRunCoordinator } from "../../runs/index.ts";
import type { AgentAdmissions } from "../agent-admissions.ts";
import { postMessage } from "../decisions.ts";
import { imageMentionBlock, mentionBlock } from "../mention-block.ts";
import {
	type AssetBindFailure,
	type AssetPromotion,
	bindMessageAssets,
	resolveRequestedAssets,
} from "../message-assets.ts";
import type { RoomsStore } from "../store.ts";
import type { Seat } from "./gates.ts";

type PostRefusal =
	| { kind: AssetBindFailure; imageId: ImageId }
	| { kind: "context" }
	| { kind: "thinking" };

// Thrown inside the post's transaction, so the attachments it bound are free
// again.
class PostRefused extends Error {
	override name = "PostRefused";
	readonly refusal: PostRefusal;

	constructor(refusal: PostRefusal) {
		super(`The post was refused: ${refusal.kind}.`);
		this.refusal = refusal;
	}
}

function answerRefused(c: Context, refusal: PostRefusal): Response {
	switch (refusal.kind) {
		case "bound":
			return fail(
				c,
				409,
				"invalid_request",
				`Attachment ${refusal.imageId} is already part of a message.`,
			);
		case "missing":
			return fail(
				c,
				404,
				"not_found",
				`Attachment ${refusal.imageId} is not available.`,
			);
		case "thinking":
			return fail(
				c,
				400,
				"invalid_request",
				"The thinking settings do not match this program and model.",
			);
		case "context":
			return fail(
				c,
				400,
				"invalid_request",
				"The pupa-context patch in this message does not apply. Read the agreement and send a patch whose fields match it.",
			);
		default: {
			const _exhaustive: never = refusal;
			return _exhaustive;
		}
	}
}

export function messageRoutes(
	app: Hono,
	{
		store,
		seated,
		coordinator,
		objectStore,
		dataDir,
		admissionsOf,
	}: {
		store: RoomsStore;
		seated: Gate<[Seat]>;
		coordinator: DurableRunCoordinator;
		objectStore: ObjectStore;
		dataDir: string;
		admissionsOf: (members: readonly Member[]) => Promise<AgentAdmissions>;
	},
): void {
	mount(
		app,
		webApi.postMessage,
		withBody(
			seated,
			PostMessageRequest,
			async (c, request, { room, member }) => {
				const { body, clientMessageId } = request;
				const requested = request.images ?? [];
				const reused = request.reusedImages ?? [];
				function posted(messageId: MessageId) {
					return c.json(
						{ messageId } satisfies z.infer<typeof PostMessageResponse>,
						201,
					);
				}
				const key =
					clientMessageId === undefined
						? undefined
						: {
								deliveryId: room.delivery.id,
								authorId: member.id,
								clientMessageId,
							};
				const repeated =
					key === undefined ? undefined : await store.messageByClientId(key);
				if (repeated !== undefined) return posted(repeated);
				if (request.checkOnly) return notFound(c);
				function ordered(images: MessageImage[]) {
					const order = request.imageOrder;
					return order
						? images.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
						: images;
				}
				const state = room.state();
				const { members } = state;
				const { admissions, contracts } = await admissionsOf(members);
				const hasAttachments = requested.length > 0 || reused.length > 0;
				const resolvedAssets = hasAttachments
					? await resolveRequestedAssets({
							store,
							dataDir,
							deliveryId: room.delivery.id,
							state,
							images: requested,
							reusedImages: reused,
						})
					: [];
				const block = hasAttachments
					? imageMentionBlock(
							members,
							body,
							admissions,
							(machineId) => contracts.get(machineId),
							resolvedAssets.length > 0 ? ordered(resolvedAssets) : undefined,
						)
					: mentionBlock(members, body, admissions);
				if (block !== null) {
					return refuse(c, { kind: "program_not_ready", hint: block });
				}
				const toPromote: AssetPromotion[] = [];
				const outcome = await room
					.transaction(async () => {
						const id = newId.message();
						const holder =
							key === undefined
								? id
								: await store.claimClientMessageId(key, id);
						if (holder !== id) return { id: holder, events: [] };
						const bound = await bindMessageAssets({
							store,
							dataDir,
							deliveryId: room.delivery.id,
							state: room.state(),
							messageId: id,
							requested,
							reused,
						});
						if (!bound.ok) {
							throw new PostRefused({
								kind: bound.reason,
								imageId: bound.imageId,
							});
						}
						toPromote.push(...bound.toPromote);
						const decision = postMessage(
							room.state(),
							member,
							body,
							ordered(bound.images),
							request.thinking ?? [],
							id,
							request.sync,
						);
						if (!decision.ok) {
							throw new PostRefused({ kind: decision.reason });
						}
						await room.append(decision.events);
						return decision;
					})
					.catch((error: unknown) => {
						if (error instanceof PostRefused) return error;
						throw error;
					});
				if (outcome instanceof PostRefused) {
					return answerRefused(c, outcome.refusal);
				}
				for (const item of toPromote) {
					await promoteCommittedClaim({
						store,
						objectStore,
						deliveryId: room.delivery.id,
						imageId: item.imageId,
						stagingKey: item.stagingKey,
						sha256: item.sha256,
					}).catch(() => undefined);
				}
				if (outcome.events.some((event) => event.kind === "run.queued")) {
					await coordinator.waitForQueuedRuns();
				}
				return posted(outcome.id);
			},
		),
	);
}
