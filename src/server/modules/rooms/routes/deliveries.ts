import { setTimeout as sleep } from "node:timers/promises";
import type { Context, Hono } from "hono";
import type { z } from "zod";
import type {
	HumanMember,
	Member,
} from "../../../../../packages/contract/src/events.ts";
import {
	CheckId,
	DeliveryId,
	ImageId,
	type MachineId,
	type MemberId,
	type MessageId,
	newId,
	RunId,
} from "../../../../../packages/contract/src/ids.ts";
import {
	AttachmentMediaType,
	imageNameFromHeader,
	imageNameHeader,
	imageSentences,
	MessageImage,
	maxBytesForMediaType,
	modalityOf,
} from "../../../../../packages/contract/src/images.ts";
import { may, policy } from "../../../../../packages/contract/src/orgs.ts";
import {
	type Admission,
	admissionOf,
	blocksMention,
	offlinePrograms,
} from "../../../../../packages/contract/src/programs.ts";
import { followUpRun } from "../../../../../packages/contract/src/room.ts";
import { offersThinking } from "../../../../../packages/contract/src/thinking.ts";
import {
	contextSequenceHeader,
	type Version,
} from "../../../../../packages/contract/src/version.ts";
import {
	AddAgentRequest,
	type AddAgentResponse,
	type AgentReadinessList,
	CreateDeliveryRequest,
	type CreatedImageUpload,
	CreateImageUploadRequest,
	DecideCheckRequest,
	type DeliveryList,
	PatchContextRequest,
	PostMessageRequest,
	type PostMessageResponse,
	type UploadedImage,
	type User,
	webApi,
} from "../../../../../packages/contract/src/web-api.ts";
import type { Callers } from "../../../callers.ts";
import type { EventStream } from "../../../event-stream.ts";
import {
	fail,
	type Gate,
	mount,
	notFound,
	refuse,
	withBody,
} from "../../../http.ts";
import type { DeliveryRecord, MachineStateRecord } from "../../../store.ts";
import { recordTiming, timeSpan } from "../../../timing.ts";
import type { SessionKey, Sessions } from "../../accounts/index.ts";
import {
	claimToMessageImage,
	imageResponseHeaders,
	magicMatches,
	type ObjectStore,
	objectTransferPrefix,
	promoteCommittedClaim,
	readImage,
	referencedImageIds,
	removeImage,
	sha256OfBytes,
	sha256OfStream,
} from "../../images/index.ts";
import type { DurableRunCoordinator } from "../../runs/index.ts";
import type { SandboxKeeper } from "../../sandboxes/index.ts";
import { machineStanding, readinessOf } from "../agent-readiness.ts";
import { decideCheck } from "../checks.ts";
import { addAgent, admit, patchContext, postMessage } from "../decisions.ts";
import { imageMentionBlock, mentionBlock } from "../mention-block.ts";
import {
	type AssetPromotion,
	bindMessageAssets,
	resolveRequestedAssets,
} from "../message-assets.ts";
import { yesForRetry } from "../owner-commands.ts";
import type { Room } from "../room.ts";
import type { CreatedDelivery, Rooms } from "../rooms.ts";
import type { RoomsStore } from "../store.ts";
import { historyRoutes } from "./history.ts";

const claimCheckTtlMs = 24 * 60 * 60 * 1000;

export type Seat = {
	user: User;
	room: Room;
	member: HumanMember;
	session: SessionKey;
};

export type ReadSeat = {
	user: User;
	delivery: DeliveryRecord;
	member: HumanMember;
	session: SessionKey;
};

class PostRefused extends Error {
	override name = "PostRefused";
	readonly reason: "bound" | "missing" | "patch" | "thinking";

	constructor(reason: PostRefused["reason"]) {
		super(`The post was refused: ${reason}.`);
		this.reason = reason;
	}
}

export const readSeatedIn =
	({
		store,
		sessions,
	}: {
		store: RoomsStore;
		sessions: Sessions;
	}): Gate<[ReadSeat]> =>
	(handler) =>
		sessions.required(async (c, user, session) => {
			const id = DeliveryId.safeParse(c.req.param("id"));
			if (!id.success) return notFound(c);
			const seat = await timeSpan(c.req.raw, "seat", () =>
				store.roomSeat(id.data, user.id),
			);
			if (seat === "not_found") return notFound(c);
			if (seat === "not_member") return refuse(c, { kind: "not_member" });
			return handler(c, {
				user,
				delivery: seat.delivery,
				member: seat.member,
				session,
			});
		});

export const seatedIn =
	({ rooms, sessions }: { rooms: Rooms; sessions: Sessions }): Gate<[Seat]> =>
	(handler) =>
		sessions.required(async (c, user, session) => {
			const id = DeliveryId.safeParse(c.req.param("id"));
			if (!id.success) return notFound(c);
			const seatStart = performance.now();
			const response = await rooms.withRoom(id.data, async (room) => {
				let admitted = admit(room.state(), user);
				if (!admitted.ok) {
					await room.transaction(async () => {});
					admitted = admit(room.state(), user);
				}
				recordTiming(c.req.raw, "seat", performance.now() - seatStart);
				return admitted.ok
					? handler(c, { user, room, member: admitted.member, session })
					: refuse(c, admitted.rejection);
			});
			if (response === undefined) {
				recordTiming(c.req.raw, "seat", performance.now() - seatStart);
				return notFound(c);
			}
			return response;
		});

export const answerCreated = (c: Context, created: CreatedDelivery) =>
	created.ok ? c.json(created.delivery, 201) : refuse(c, created.rejection);

export const deliveryRoutes = (
	app: Hono,
	{
		store,
		rooms,
		sessions,
		coordinator,
		eventStream,
		objectStore,
		heartbeatMs,
		closing,
		dataDir,
		callers,
		sandboxes,
	}: {
		store: RoomsStore;
		rooms: Rooms;
		sessions: Sessions;
		callers: Callers;
		coordinator: DurableRunCoordinator;
		eventStream: EventStream;
		objectStore: ObjectStore;
		heartbeatMs: number;
		closing: AbortSignal;
		dataDir: string;
		sandboxes?: SandboxKeeper;
	},
) => {
	const admissionsAndContractsOf = async (members: readonly Member[]) => {
		const machineStates = new Map<
			MachineId,
			Promise<MachineStateRecord | undefined>
		>();
		const admissions = new Map<MemberId, Admission>();
		const contracts = new Map<MachineId, Version | undefined>();

		for (const member of members) {
			if (member.kind !== "agent" || member.agent.host.kind !== "machine") {
				continue;
			}
			const { machineId, machineName } = member.agent.host;
			const loading =
				machineStates.get(machineId) ?? store.machineState(machineId);
			machineStates.set(machineId, loading);
			const mState = await loading;
			const { runner } = member.agent;
			if (mState === undefined) {
				admissions.set(
					member.id,
					admissionOf(
						machineName,
						runner,
						"revoked",
						offlinePrograms()[runner],
						false,
					),
				);
				contracts.set(machineId, undefined);
				continue;
			}
			const nowMs = Date.now();
			const withinGrace =
				(mState.graceUntil !== null && nowMs < Date.parse(mState.graceUntil)) ||
				(mState.lastSeenAt !== null &&
					nowMs < Date.parse(mState.lastSeenAt) + coordinator.graceWindowMs);
			const { admission, contract } = machineStanding(
				{ machineName, runner },
				mState,
				coordinator.machineView(mState),
				{ withinGrace, wakesSandboxes: sandboxes !== undefined },
			);
			admissions.set(member.id, admission);
			contracts.set(machineId, contract);
		}
		return { admissions, contracts };
	};

	const readSeated = readSeatedIn({ store, sessions });
	const seated = seatedIn({ rooms, sessions });

	app.put(`${objectTransferPrefix}/:token`, async (c) => {
		const ticket = objectStore.verifyTransferToken?.(c.req.param("token"));
		if (ticket === undefined || ticket.action !== "put") return notFound(c);
		const parts = ticket.objectKey.split("/");
		const parsedDeliveryId =
			parts[0] === "staging" && parts.length === 3
				? DeliveryId.safeParse(parts[1])
				: undefined;
		const parsedImageId =
			parts[0] === "staging" && parts.length === 3
				? ImageId.safeParse(parts[2])
				: undefined;
		if (!parsedDeliveryId?.success || !parsedImageId?.success) {
			return notFound(c);
		}
		const claim = await store.imageClaim(
			parsedDeliveryId.data,
			parsedImageId.data,
		);
		if (claim === undefined || claim.status !== "pending") {
			return fail(
				c,
				409,
				"invalid_request",
				"This upload ticket has already been completed or expired.",
			);
		}
		const declared = AttachmentMediaType.safeParse(
			c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase(),
		);
		if (!declared.success || declared.data !== ticket.mediaType) {
			return fail(
				c,
				400,
				"invalid_request",
				"Upload content-type must match the presigned mediaType.",
			);
		}
		const bytes = new Uint8Array(await c.req.arrayBuffer());
		if (bytes.byteLength !== ticket.bytes) {
			return fail(
				c,
				400,
				"invalid_request",
				"Uploaded byte length does not match the claimed size.",
			);
		}
		await objectStore.putObject(ticket.objectKey, bytes, ticket.mediaType);
		return c.body(null, 200);
	});

	app.get(`${objectTransferPrefix}/:token`, async (c) => {
		const ticket = objectStore.verifyTransferToken?.(c.req.param("token"));
		if (ticket === undefined || ticket.action !== "get") return notFound(c);
		const bytes = await objectStore.readObject(ticket.objectKey);
		if (bytes === undefined) return notFound(c);
		return new Response(Uint8Array.from(bytes), {
			status: 200,
			headers: imageResponseHeaders({
				name: ticket.name,
				mediaType: ticket.mediaType,
			}),
		});
	});

	mount(
		app,
		webApi.deliveries,
		sessions.required(async (c, user) => {
			const deliveries = await timeSpan(
				c.req.raw,
				"db",
				() => store.deliveriesForUser(user.id),
				(rows) => `n=${rows.length}`,
			);
			return c.json({ deliveries } satisfies z.infer<typeof DeliveryList>);
		}),
	);

	mount(
		app,
		webApi.createDelivery,
		withBody(
			sessions.required,
			CreateDeliveryRequest,
			async (c, body, user) => {
				const home = (await store.orgsOf(user.id)).find((org) =>
					may("createOrgDelivery", callers.of(user, org)),
				);
				if (home === undefined) return refuse(c, { kind: "no_org" });
				const created = await rooms.create(user, body, { id: home.id });
				return answerCreated(c, created);
			},
		),
	);

	historyRoutes(app, {
		store,
		readSeated,
		sessions,
		eventStream,
		heartbeatMs,
		closing,
	});

	mount(
		app,
		webApi.addAgent,
		withBody(
			seated,
			AddAgentRequest,
			async (c, body, { user, room, member }) => {
				const caller = await callers.in(user, room.delivery.orgId);
				const mayRunServerAgents = may("runServerAgents", caller);
				const mayRunSandboxAgents = may("runSandboxAgents", caller);
				const wakesSandboxes = sandboxes !== undefined;
				const placed = await room.transaction(async () => {
					const machineState =
						body.host.kind === "machine"
							? await store.machineState(body.host.machineId)
							: undefined;
					const machineAdmission =
						machineState === undefined
							? undefined
							: await coordinator.machineAdmission(
									machineState.id,
									machineState.name,
									body.runner,
								);
					const decision = addAgent(
						room.state(),
						{
							member,
							mayRunServerAgents,
							mayRunSandboxAgents,
							wakesSandboxes,
						},
						body,
						(id) => (machineState?.id === id ? machineState : undefined),
						(id, runner) =>
							machineState?.id === id && machineAdmission !== undefined
								? machineAdmission
								: admissionOf(
										"这台机器",
										runner,
										"revoked",
										offlinePrograms()[runner],
										false,
									),
						(id) => (machineState?.id === id ? machineState.mounts : []),
					);
					if (!decision.ok) return decision;
					const joinedEvent = decision.events.find(
						(event) => event.kind === "member.joined",
					);
					const joinedHost =
						joinedEvent?.kind === "member.joined" &&
						joinedEvent.member.kind === "agent"
							? joinedEvent.member.agent.host
							: undefined;
					if (joinedHost?.kind === "machine" && "sandbox" in joinedHost) {
						await sandboxes?.register({
							id: joinedHost.machineId,
							ownerId: user.id,
							name: joinedHost.machineName,
							createdAt: new Date().toISOString(),
							sandbox: true,
						});
					}
					await room.append(decision.events);
					if (
						joinedEvent?.kind === "member.joined" &&
						joinedEvent.member.kind === "agent" &&
						joinedEvent.member.agent.workspace !== undefined
					) {
						const ws = joinedEvent.member.agent.workspace;
						const host = joinedEvent.member.agent.host;
						const nowIso = new Date().toISOString();
						await store.insertWorkspace({
							id: ws.id,
							deliveryId: room.delivery.id,
							memberId: joinedEvent.member.id,
							hostKind: host.kind,
							machineId: host.kind === "machine" ? host.machineId : null,
							backing: ws.backing,
							syncMode: ws.syncMode,
							createdAt: nowIso,
							updatedAt: nowIso,
						});
					}
					if (body.host.kind === "server") {
						await store.closeInvitesNotAllowedBy(
							room.delivery.id,
							policy.runServerAgents,
							new Date().toISOString(),
						);
					}
					return decision;
				});
				if (!placed.ok) return refuse(c, placed.rejection);
				if (body.host.kind === "sandbox") sandboxes?.kick();
				return c.json(
					{ memberId: placed.id } satisfies z.infer<typeof AddAgentResponse>,
					201,
				);
			},
		),
	);

	mount(
		app,
		webApi.agentReadiness,
		readSeated(async (c, { delivery }) => {
			const members = await store.roomMembers(delivery.id);
			const { admissions } = await admissionsAndContractsOf(members);
			return c.json(readinessOf(admissions) satisfies AgentReadinessList);
		}),
	);

	mount(
		app,
		webApi.createImageUpload,
		withBody(
			readSeated,
			CreateImageUploadRequest,
			async (c, body, { delivery, member }) => {
				const name = imageNameFromHeader(encodeURIComponent(body.name));
				const image = MessageImage.parse({
					id: newId.image(),
					name,
					mediaType: body.mediaType,
					bytes: body.bytes,
				});
				const objectKey = objectStore.stagingKey(delivery.id, image.id);
				const nowMs = Date.now();
				await store.insertImageClaim({
					id: image.id,
					deliveryId: delivery.id,
					uploaderId: member.id,
					name: image.name,
					mediaType: image.mediaType,
					bytes: image.bytes,
					objectKey,
					status: "pending",
					createdAt: new Date(nowMs).toISOString(),
					expiresAt: new Date(nowMs + claimCheckTtlMs).toISOString(),
				});
				const upload = await objectStore.presignUpload({
					objectKey,
					mediaType: image.mediaType,
					bytes: image.bytes,
				});
				return c.json({ image, upload } satisfies CreatedImageUpload, 201);
			},
		),
	);

	mount(
		app,
		webApi.completeImageUpload,
		readSeated(async (c, { delivery }) => {
			const imageId = ImageId.safeParse(c.req.param("imageId"));
			if (!imageId.success) return notFound(c);
			const claim = await store.imageClaim(delivery.id, imageId.data);
			if (claim === undefined) return notFound(c);
			if (claim.status !== "pending") {
				return c.json({
					image: claimToMessageImage(claim),
				} satisfies UploadedImage);
			}
			const nowMs = Date.now();
			const stagingKey = objectStore.stagingKey(delivery.id, claim.id);
			const completingKey = `staging/${delivery.id}/completing_${nowMs + 15_000}_${claim.id}`;
			const won = await store.claimPendingImageCompletion(
				delivery.id,
				claim.id,
				stagingKey,
				completingKey,
				nowMs,
			);
			if (!won) {
				const deadline = Date.now() + 2_000;
				while (Date.now() < deadline) {
					const latest = await store.imageClaim(delivery.id, imageId.data);
					if (latest === undefined) return notFound(c);
					if (latest.status !== "pending") {
						return c.json({
							image: claimToMessageImage(latest),
						} satisfies UploadedImage);
					}
					await sleep(10);
				}
				return fail(
					c,
					409,
					"invalid_request",
					"Image upload completion is already in progress.",
				);
			}
			const committedKey = objectStore.committedKey(delivery.id, claim.id);
			try {
				if (!(await objectStore.copyObject(stagingKey, committedKey))) {
					await store.releasePendingImageCompletion(
						delivery.id,
						claim.id,
						completingKey,
						stagingKey,
					);
					return fail(
						c,
						400,
						"invalid_request",
						"Upload payload was not found in object storage.",
					);
				}
				const inspectBytes = modalityOf(claim.mediaType) === "text" ? 512 : 16;
				const head = await objectStore.inspectObject(
					committedKey,
					inspectBytes,
				);
				if (head === undefined) {
					await objectStore.deleteObject(committedKey).catch(() => undefined);
					await objectStore.deleteObject(stagingKey).catch(() => undefined);
					await store.deletePendingImageClaim(delivery.id, claim.id);
					return fail(
						c,
						400,
						"invalid_request",
						"Upload payload was not found in object storage.",
					);
				}
				const maxBytes = maxBytesForMediaType(claim.mediaType);
				if (head.bytes > maxBytes) {
					await objectStore.deleteObject(committedKey).catch(() => undefined);
					await objectStore.deleteObject(stagingKey).catch(() => undefined);
					await store.deletePendingImageClaim(delivery.id, claim.id);
					return fail(
						c,
						413,
						"invalid_request",
						imageSentences.size(claim.name, maxBytes),
					);
				}
				if (
					head.bytes !== claim.bytes ||
					!magicMatches(claim.mediaType, head.headerBytes, {
						prefix: head.headerBytes.byteLength < head.bytes,
					})
				) {
					await objectStore.deleteObject(committedKey).catch(() => undefined);
					await objectStore.deleteObject(stagingKey).catch(() => undefined);
					await store.deletePendingImageClaim(delivery.id, claim.id);
					return fail(
						c,
						400,
						"invalid_request",
						imageSentences.type(claim.name),
					);
				}
				const stream = await objectStore.streamObject(committedKey);
				const sha256 =
					stream === undefined ? undefined : await sha256OfStream(stream.body);
				const staged = await store.markImageClaimStaged(
					delivery.id,
					claim.id,
					committedKey,
					completingKey,
					sha256,
				);
				if (staged === undefined) {
					const latest = await store.imageClaim(delivery.id, claim.id);
					if (latest !== undefined && latest.status !== "pending") {
						return c.json({
							image: claimToMessageImage(latest),
						} satisfies UploadedImage);
					}
					if (latest === undefined) {
						await objectStore.deleteObject(committedKey).catch(() => undefined);
					}
					return notFound(c);
				}
				if (stagingKey !== committedKey) {
					await objectStore.deleteObject(stagingKey).catch(() => undefined);
				}
				return c.json({
					image: claimToMessageImage(staged),
				} satisfies UploadedImage);
			} catch (error) {
				await store
					.releasePendingImageCompletion(
						delivery.id,
						claim.id,
						completingKey,
						stagingKey,
					)
					.catch(() => undefined);
				throw error;
			}
		}),
	);

	mount(
		app,
		webApi.uploadImage,
		readSeated(async (c, { delivery, member }) => {
			const name = imageNameFromHeader(c.req.header(imageNameHeader));
			const declared = AttachmentMediaType.safeParse(
				c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase(),
			);
			if (!declared.success) {
				return fail(c, 400, "invalid_request", imageSentences.type(name));
			}
			const bytes = new Uint8Array(await c.req.arrayBuffer());
			const maxBytes = maxBytesForMediaType(declared.data);
			if (bytes.byteLength > maxBytes) {
				return fail(
					c,
					413,
					"invalid_request",
					imageSentences.size(name, maxBytes),
				);
			}
			if (!magicMatches(declared.data, bytes)) {
				return fail(c, 400, "invalid_request", imageSentences.type(name));
			}
			const sha256 = sha256OfBytes(bytes);
			const image = MessageImage.parse({
				id: newId.image(),
				name,
				mediaType: declared.data,
				bytes: bytes.byteLength,
			});
			const objectKey = objectStore.committedKey(delivery.id, image.id);
			await objectStore.putObject(objectKey, bytes, image.mediaType);
			const nowMs = Date.now();
			await store.insertImageClaim({
				id: image.id,
				deliveryId: delivery.id,
				uploaderId: member.id,
				name: image.name,
				mediaType: image.mediaType,
				bytes: image.bytes,
				objectKey,
				status: "staged",
				createdAt: new Date(nowMs).toISOString(),
				expiresAt: new Date(nowMs + claimCheckTtlMs).toISOString(),
				sha256,
			});
			return c.json({ image } satisfies UploadedImage, 201);
		}),
	);

	mount(
		app,
		webApi.image,
		readSeated(async (c, { delivery }) => {
			const imageId = ImageId.safeParse(c.req.param("imageId"));
			if (!imageId.success) return notFound(c);
			if (!(await store.hasImageRef(delivery.id, imageId.data))) {
				return notFound(c);
			}
			const claim = await store.imageClaim(delivery.id, imageId.data);
			if (claim !== undefined) {
				const image = claimToMessageImage(claim);
				let resolved = await objectStore.presignDownload({
					objectKey: claim.objectKey,
					image,
					deliveryId: delivery.id,
				});
				if (resolved === undefined && claim.sha256 !== null) {
					const canonicalKey = objectStore.assetBlobKey(
						delivery.id,
						claim.sha256,
					);
					if (canonicalKey !== claim.objectKey) {
						resolved = await objectStore.presignDownload({
							objectKey: canonicalKey,
							image,
							deliveryId: delivery.id,
						});
					}
				}
				if (resolved === undefined) return notFound(c);
				if (resolved.kind === "redirect") {
					return c.redirect(resolved.url, 307);
				}
				return new Response(Uint8Array.from(resolved.bytes), {
					status: 200,
					headers: imageResponseHeaders(image),
				});
			}
			const legacy = readImage(dataDir, delivery.id, imageId.data);
			if (legacy === undefined) return notFound(c);
			return new Response(Uint8Array.from(legacy.bytes), {
				status: 200,
				headers: imageResponseHeaders(legacy.image),
			});
		}),
	);

	mount(
		app,
		webApi.deleteImage,
		readSeated(async (c, { delivery }) => {
			const imageId = ImageId.safeParse(c.req.param("imageId"));
			if (!imageId.success) return notFound(c);
			const outcome = await store.deleteUnboundImageClaim(
				delivery.id,
				imageId.data,
			);
			if (outcome.kind === "bound") {
				return fail(
					c,
					409,
					"invalid_request",
					"That image is already part of a message.",
				);
			}
			if (outcome.kind === "deleted") {
				await objectStore.deleteObject(outcome.objectKey).catch(() => {});
				return c.body(null, 204);
			}
			const legacyBound = await rooms.withRoom(delivery.id, (room) =>
				room.transaction(async () => {
					if (referencedImageIds(room.state()).has(imageId.data)) {
						return true;
					}
					removeImage(dataDir, delivery.id, imageId.data);
					return false;
				}),
			);
			if (legacyBound === true) {
				return fail(
					c,
					409,
					"invalid_request",
					"That image is already part of a message.",
				);
			}
			return c.body(null, 204);
		}),
	);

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
				const posted = (messageId: MessageId) =>
					c.json(
						{ messageId } satisfies z.infer<typeof PostMessageResponse>,
						201,
					);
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
				const { admissions, contracts } =
					await admissionsAndContractsOf(members);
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
				let refusedImage: ImageId | undefined;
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
							refusedImage = bound.imageId;
							throw new PostRefused(bound.reason);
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
							throw new PostRefused(
								decision.reason === "thinking" ? "thinking" : "patch",
							);
						}
						await room.append(decision.events);
						return decision;
					})
					.catch((error: unknown) => {
						if (error instanceof PostRefused) return error.reason;
						throw error;
					});
				if (outcome === "bound") {
					return fail(
						c,
						409,
						"invalid_request",
						`Attachment ${refusedImage} is already part of a message.`,
					);
				}
				if (outcome === "missing") {
					return fail(
						c,
						404,
						"not_found",
						`Attachment ${refusedImage} is not available.`,
					);
				}
				if (outcome === "thinking") {
					return fail(
						c,
						400,
						"invalid_request",
						"The thinking settings do not match this program and model.",
					);
				}
				if (outcome === "patch") {
					return fail(
						c,
						400,
						"invalid_request",
						"The pupa-context patch in this message does not apply. Read the agreement and send a patch whose fields match it.",
					);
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
					await coordinator.drainOutboxOnce();
					coordinator.kickOutbox();
				}
				return posted(outcome.id);
			},
		),
	);

	mount(
		app,
		webApi.patchContext,
		withBody(
			seated,
			PatchContextRequest,
			async (c, { patches, base }, { room, member }) => {
				const written = await room.transaction(async () => {
					const decision = patchContext(room.state(), member, patches, base);
					if (!decision.ok) return decision;
					if (decision.events.length > 0) await room.append(decision.events);
					return { ok: true as const, seq: room.state().lastSeq };
				});
				if (!written.ok) {
					return written.reason === "stale"
						? fail(
								c,
								409,
								"stale_context",
								"The agreement changed before this edit was saved. Read the agreement again and send the patch with that base.",
							)
						: fail(
								c,
								400,
								"invalid_request",
								"That agreement patch does not apply. Send a non-empty patch, and include the current value of each field you change as base.",
							);
				}
				c.header(contextSequenceHeader, String(written.seq));
				return c.body(null, 204);
			},
		),
	);

	mount(
		app,
		webApi.decideCheck,
		withBody(
			seated,
			DecideCheckRequest,
			async (c, { agreed, authorizesRun }, ctx) => {
				const checkId = CheckId.safeParse(c.req.param("checkId"));
				if (!checkId.success) return notFound(c);
				const decision = await ctx.room.transaction(async () => {
					const made = decideCheck(
						ctx.room.state(),
						ctx.member,
						checkId.data,
						agreed,
						authorizesRun === true,
					);
					if (made.ok && made.events.length > 0) {
						await ctx.room.append(made.events);
					}
					return made;
				});
				if (decision.ok) return c.body(null, 204);
				return decision.reason === "not_found"
					? notFound(c)
					: fail(
							c,
							403,
							"forbidden",
							"Only a person in this room decides a check. An agent proposes one.",
						);
			},
		),
	);

	mount(
		app,
		webApi.cancelRun,
		seated(async (c, { room }) => {
			const runId = RunId.safeParse(c.req.param("runId"));
			if (!runId.success) return notFound(c);
			if (room.state().runs.has(runId.data)) {
				await coordinator.cancelRun(room.delivery.id, runId.data);
			}
			return c.body(null, 202);
		}),
	);

	mount(
		app,
		webApi.retryRun,
		seated(async (c, { room }) => {
			const runId = RunId.safeParse(c.req.param("runId"));
			if (!runId.success) return notFound(c);
			const run = room.state().runs.get(runId.data);
			if (
				run?.status.kind !== "finished" ||
				run.status.outcome.kind !== "failed"
			) {
				return notFound(c);
			}
			const agent = room
				.state()
				.members.find((member) => member.id === run.agentId);
			if (agent?.kind !== "agent" || agent.agent.host.kind !== "machine") {
				return notFound(c);
			}
			const machine = await store.machine(agent.agent.host.machineId);
			const { admissions } = await admissionsAndContractsOf(
				room.state().members,
			);
			const admission = admissions.get(run.agentId);
			if (
				machine === undefined ||
				run.status.outcome.failure.reason === "machine-revoked" ||
				admission?.kind === "revoked"
			) {
				return fail(
					c,
					409,
					"program_not_ready",
					`「${agent.agent.host.machineName}」的凭证已经撤销。重新连接会换成一台新机器，原来的 Agent 还绑在旧机器上，不能在这里重新发起。`,
				);
			}
			if (admission !== undefined && blocksMention(admission)) {
				return fail(c, 409, "program_not_ready", admission.hint);
			}
			const written = await room.append((state) => {
				if (followUpRun([...state.runs.values()], run) !== undefined) return [];
				const yes = yesForRetry(state, run);
				return [
					{
						kind: "run.queued" as const,
						run: {
							id: newId.run(),
							agentId: run.agentId,
							triggerMessageId: run.triggerMessageId,
							...(!offersThinking(agent.agent.runner) ||
							run.thinking === undefined
								? {}
								: { thinking: run.thinking }),
							...(run.sync === undefined ? {} : { sync: run.sync }),
							...(yes === undefined ? {} : { continues: yes.id }),
						},
					},
				];
			});
			if (written.some((event) => event.kind === "run.queued")) {
				await coordinator.drainOutboxOnce();
				coordinator.kickOutbox();
			}
			return c.body(null, 202);
		}),
	);
};
