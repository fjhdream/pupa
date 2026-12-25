import type {
	DeliveryId,
	ImageId,
	MessageId,
} from "../../../../packages/contract/src/ids.ts";
import {
	imagesOf,
	type MessageImage,
} from "../../../../packages/contract/src/images.ts";
import type { RoomState } from "../../../../packages/contract/src/room.ts";
import type { Sha256 } from "../../../../packages/contract/src/workspaces.ts";
import {
	claimToMessageImage,
	readImage,
	referencedImageIds,
} from "../images/index.ts";
import type { RoomsStore } from "./store.ts";

export type AssetPromotion = {
	imageId: ImageId;
	stagingKey: string;
	sha256: Sha256 | null;
};

export type AssetBindFailure = "bound" | "missing";

const findStateImage = (
	state: RoomState,
	imageId: ImageId,
): MessageImage | undefined => {
	for (let i = state.items.length - 1; i >= 0; i -= 1) {
		const item = state.items[i];
		if (item?.kind !== "message") continue;
		const match = imagesOf(item.message).find((img) => img.id === imageId);
		if (match !== undefined) return match;
	}
	return undefined;
};

export const resolveRequestedAssets = async ({
	store,
	dataDir,
	deliveryId,
	state,
	images,
	reusedImages,
}: {
	store: Pick<RoomsStore, "hasImageRef" | "imageClaim">;
	dataDir: string;
	deliveryId: DeliveryId;
	state: RoomState;
	images: readonly ImageId[];
	reusedImages: readonly ImageId[];
}): Promise<MessageImage[]> => {
	const resolved: MessageImage[] = [];
	const seen = new Set<ImageId>();

	for (const imageId of images) {
		if (seen.has(imageId)) continue;
		seen.add(imageId);
		const claim = await store.imageClaim(deliveryId, imageId);
		if (claim !== undefined) {
			resolved.push(claimToMessageImage(claim));
			continue;
		}
		const legacy = readImage(dataDir, deliveryId, imageId);
		if (legacy !== undefined) resolved.push(legacy.image);
	}

	if (reusedImages.length > 0) {
		const bound = referencedImageIds(state);
		for (const imageId of reusedImages) {
			if (seen.has(imageId)) continue;
			seen.add(imageId);
			const isCommitted =
				bound.has(imageId) || (await store.hasImageRef(deliveryId, imageId));
			if (!isCommitted) continue;
			const claim = await store.imageClaim(deliveryId, imageId);
			if (claim !== undefined) {
				resolved.push(claimToMessageImage(claim));
				continue;
			}
			const fromState = findStateImage(state, imageId);
			if (fromState !== undefined) {
				resolved.push(fromState);
				continue;
			}
			const legacy = readImage(dataDir, deliveryId, imageId);
			if (legacy !== undefined) resolved.push(legacy.image);
		}
	}

	return resolved;
};

export const bindMessageAssets = async ({
	store,
	dataDir,
	deliveryId,
	state,
	messageId,
	requested,
	reused,
}: {
	store: Pick<
		RoomsStore,
		"bindImageClaimToMessage" | "hasImageRef" | "imageClaim"
	>;
	dataDir: string;
	deliveryId: DeliveryId;
	state: RoomState;
	messageId: MessageId;
	requested: readonly ImageId[];
	reused: readonly ImageId[];
}): Promise<
	| { ok: true; images: MessageImage[]; toPromote: AssetPromotion[] }
	| { ok: false; reason: AssetBindFailure; imageId: ImageId }
> => {
	const bound = referencedImageIds(state);
	const images: MessageImage[] = [];
	const toPromote: AssetPromotion[] = [];

	for (const imageId of requested) {
		if (bound.has(imageId) || images.some((image) => image.id === imageId)) {
			return { ok: false, reason: "bound", imageId };
		}
		const claim = await store.imageClaim(deliveryId, imageId);
		if (claim !== undefined) {
			if (claim.status === "committed" || claim.messageId !== null) {
				return { ok: false, reason: "bound", imageId };
			}
			const nowIso = new Date().toISOString();
			if (
				claim.status !== "staged" ||
				(claim.expiresAt !== null &&
					Date.parse(claim.expiresAt) <= Date.parse(nowIso))
			) {
				return { ok: false, reason: "missing", imageId };
			}
			const boundClaim = await store.bindImageClaimToMessage({
				deliveryId,
				imageId: claim.id,
				messageId,
				nowIso,
			});
			if (boundClaim === undefined) {
				const after = await store.imageClaim(deliveryId, imageId);
				if (
					after !== undefined &&
					(after.status === "committed" || after.messageId !== null)
				) {
					return { ok: false, reason: "bound", imageId };
				}
				return { ok: false, reason: "missing", imageId };
			}
			images.push(claimToMessageImage(boundClaim));
			toPromote.push({
				imageId: boundClaim.id,
				stagingKey: boundClaim.objectKey,
				sha256: boundClaim.sha256,
			});
			continue;
		}
		const legacy = readImage(dataDir, deliveryId, imageId);
		if (legacy === undefined) return { ok: false, reason: "missing", imageId };
		images.push(legacy.image);
	}

	for (const imageId of reused) {
		if (images.some((image) => image.id === imageId)) continue;
		const isCommitted =
			bound.has(imageId) || (await store.hasImageRef(deliveryId, imageId));
		if (!isCommitted) return { ok: false, reason: "missing", imageId };
		const claim = await store.imageClaim(deliveryId, imageId);
		if (claim !== undefined) {
			images.push(claimToMessageImage(claim));
			if (claim.objectKey.startsWith("staging/")) {
				toPromote.push({
					imageId: claim.id,
					stagingKey: claim.objectKey,
					sha256: claim.sha256,
				});
			}
			continue;
		}
		const fromState = findStateImage(state, imageId);
		if (fromState !== undefined) {
			images.push(fromState);
			continue;
		}
		const legacy = readImage(dataDir, deliveryId, imageId);
		if (legacy === undefined) return { ok: false, reason: "missing", imageId };
		images.push(legacy.image);
	}

	return { ok: true, images, toPromote };
};
