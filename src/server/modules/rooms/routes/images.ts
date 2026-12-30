import type { Context, Hono } from "hono";
import {
	DeliveryId,
	ImageId,
	newId,
} from "../../../../../packages/contract/src/ids.ts";
import {
	AttachmentMediaType,
	imageNameFromHeader,
	imageNameHeader,
	imageSentences,
	MessageImage,
	maxBytesForMediaType,
} from "../../../../../packages/contract/src/images.ts";
import {
	type CreatedImageUpload,
	CreateImageUploadRequest,
	type UploadedImage,
	webApi,
} from "../../../../../packages/contract/src/web-api.ts";
import { fail, type Gate, mount, notFound, withBody } from "../../../http.ts";
import {
	claimToMessageImage,
	imageResponseHeaders,
	magicMatches,
	type ObjectStore,
	objectTransferPrefix,
	readImage,
	referencedImageIds,
	removeImage,
	sha256OfBytes,
} from "../../images/index.ts";
import { type CompletedUpload, completeUpload } from "../image-upload.ts";
import type { Rooms } from "../rooms.ts";
import type { RoomsStore } from "../store.ts";
import type { ReadSeat } from "./gates.ts";

const claimCheckTtlMs = 24 * 60 * 60 * 1000;

function answerCompleted(
	c: Context,
	name: string,
	completed: CompletedUpload,
): Response {
	switch (completed.kind) {
		case "done":
			return c.json({ image: completed.image } satisfies UploadedImage);
		case "gone":
			return notFound(c);
		case "busy":
			return fail(
				c,
				409,
				"invalid_request",
				"Image upload completion is already in progress.",
			);
		case "missing":
			return fail(
				c,
				400,
				"invalid_request",
				"Upload payload was not found in object storage.",
			);
		case "too-large":
			return fail(
				c,
				413,
				"invalid_request",
				imageSentences.size(name, completed.maxBytes),
			);
		case "wrong-type":
			return fail(c, 400, "invalid_request", imageSentences.type(name));
		default: {
			const _exhaustive: never = completed;
			return _exhaustive;
		}
	}
}

export function imageRoutes(
	app: Hono,
	{
		store,
		rooms,
		readSeated,
		objectStore,
		dataDir,
	}: {
		store: RoomsStore;
		rooms: Rooms;
		readSeated: Gate<[ReadSeat]>;
		objectStore: ObjectStore;
		dataDir: string;
	},
): void {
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
			return answerCompleted(
				c,
				claim.name,
				await completeUpload({ store, objectStore }, claim),
			);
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
			if (outcome.kind === "deleted") {
				await objectStore.deleteObject(outcome.objectKey).catch(() => {});
				return c.body(null, 204);
			}
			const isBound =
				outcome.kind === "bound" ||
				(await rooms.withRoom(delivery.id, (room) =>
					room.transaction(async () => {
						if (referencedImageIds(room.state()).has(imageId.data)) {
							return true;
						}
						removeImage(dataDir, delivery.id, imageId.data);
						return false;
					}),
				)) === true;
			return isBound
				? fail(
						c,
						409,
						"invalid_request",
						"That image is already part of a message.",
					)
				: c.body(null, 204);
		}),
	);
}
