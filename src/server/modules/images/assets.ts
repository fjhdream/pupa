import {
	blockedDeliverySentence,
	planAttachmentDelivery,
	roomChatAssets,
} from "../../../../packages/contract/src/delivery-plan.ts";
import type {
	AgentModel,
	Message,
} from "../../../../packages/contract/src/events.ts";
import type {
	DeliveryId,
	ImageId,
} from "../../../../packages/contract/src/ids.ts";
import {
	imageLimits,
	isImageMediaType,
	type MessageImage,
	needsAttachmentVersionCheck,
	webMultimodalSince,
} from "../../../../packages/contract/src/images.ts";
import type { MachineJob } from "../../../../packages/contract/src/machine-api.ts";
import type { RoomState } from "../../../../packages/contract/src/room.ts";
import {
	compareVersions,
	type Version,
	version,
} from "../../../../packages/contract/src/version.ts";
import type { Sha256 } from "../../../../packages/contract/src/workspaces.ts";
import { stageChatAssets } from "../../../runtime/chat-assets.ts";
import { RunnerFailedError } from "../../../runtime/runner-failure.ts";
import { stageImageFiles } from "../../../runtime/staged-images.ts";
import type { ExecutionWorkspace } from "../../../runtime/workspace.ts";
import type { Store } from "../../store.ts";
import { readImage, sha256OfBytes, sha256OfStream } from "./images.ts";
import type { ObjectStore } from "./object-store.ts";

type AssetStore = Pick<Store, "imageClaim" | "updateImageClaimContent">;

export const promoteCommittedClaim = async ({
	store,
	objectStore,
	deliveryId,
	imageId,
	stagingKey,
	sha256,
}: {
	store: AssetStore;
	objectStore: ObjectStore;
	deliveryId: DeliveryId;
	imageId: ImageId;
	stagingKey: string;
	sha256: Sha256 | null;
}): Promise<boolean> => {
	let resolvedSha = sha256;
	if (resolvedSha === null) {
		const stream = await objectStore.streamObject(stagingKey);
		if (stream !== undefined) {
			resolvedSha = await sha256OfStream(stream.body);
		} else {
			const bytes = await objectStore.readObject(stagingKey, {
				deliveryId,
				imageId,
			});
			if (bytes === undefined) return false;
			resolvedSha = sha256OfBytes(bytes);
		}
	}
	const assetKey = objectStore.assetBlobKey(deliveryId, resolvedSha);
	if (stagingKey !== assetKey) {
		const existing = await objectStore.inspectObject(assetKey, 1);
		if (existing === undefined) {
			const copied = await objectStore.copyObject(stagingKey, assetKey);
			if (!copied) {
				const raced = await objectStore.inspectObject(assetKey, 1);
				if (raced === undefined) return false;
			}
		}
	}
	await store.updateImageClaimContent(
		deliveryId,
		imageId,
		assetKey,
		resolvedSha,
	);
	if (stagingKey !== assetKey) {
		await objectStore.deleteObject(stagingKey).catch(() => undefined);
	}
	return true;
};

export const resolveMachineRoomAssets = async ({
	store,
	objectStore,
	deliveryId,
	assets,
	includeHashes,
}: {
	store: Pick<Store, "imageClaim">;
	objectStore: ObjectStore;
	deliveryId: DeliveryId;
	assets: readonly MessageImage[];
	includeHashes: boolean;
}): Promise<{
	imageUrls: Record<ImageId, string>;
	imageHashes: Record<ImageId, Sha256>;
}> => {
	const imageUrls: Record<ImageId, string> = {};
	const imageHashes: Record<ImageId, Sha256> = {};
	if (assets.length === 0 || (objectStore.kind !== "s3" && !includeHashes)) {
		return { imageUrls, imageHashes };
	}
	const seen = new Set<ImageId>();
	for (const image of assets) {
		if (seen.has(image.id)) continue;
		seen.add(image.id);
		const claim = await store.imageClaim(deliveryId, image.id);
		if (claim === undefined) continue;
		if (includeHashes && claim.sha256 !== null) {
			imageHashes[image.id] = claim.sha256;
		}
		if (objectStore.kind !== "s3") continue;
		let objectKey = claim.objectKey;
		if (claim.sha256 !== null) {
			const canonicalKey = objectStore.assetBlobKey(deliveryId, claim.sha256);
			if (
				canonicalKey !== objectKey &&
				(await objectStore.inspectObject(canonicalKey, 1)) !== undefined
			) {
				objectKey = canonicalKey;
			}
		}
		const presigned = await objectStore.presignDownload({
			objectKey,
			image,
			deliveryId,
			directUrl: true,
		});
		if (presigned?.kind === "redirect") {
			imageUrls[image.id] = presigned.url;
		}
	}
	return { imageUrls, imageHashes };
};

export const machineJobAssetFields = async ({
	store,
	objectStore,
	deliveryId,
	state,
	attached,
	contract,
}: {
	store: Pick<Store, "imageClaim">;
	objectStore: ObjectStore;
	deliveryId: DeliveryId;
	state: RoomState;
	attached: readonly MessageImage[];
	contract: Version;
}): Promise<
	Pick<MachineJob, "images" | "historyImages" | "imageUrls" | "imageHashes">
> => {
	const multimodal = !needsAttachmentVersionCheck(contract);
	const historyImages = multimodal
		? roomChatAssets(state, new Set(attached.map((image) => image.id)))
		: [];
	const { imageUrls, imageHashes } = await resolveMachineRoomAssets({
		store,
		objectStore,
		deliveryId,
		assets: [...attached, ...historyImages],
		includeHashes: multimodal,
	});
	return {
		...(attached.length > 0 ? { images: [...attached] } : {}),
		...(historyImages.length > 0 ? { historyImages } : {}),
		...(Object.keys(imageUrls).length > 0 ? { imageUrls } : {}),
		...(Object.keys(imageHashes).length > 0 ? { imageHashes } : {}),
	};
};

export const compatMachineJob = (
	contract: Version | undefined,
	job: MachineJob,
): MachineJob => {
	if (contract === undefined || !needsAttachmentVersionCheck(contract)) {
		return job;
	}
	const { historyImages: _history, imageHashes: _hashes, ...compat } = job;
	return compat;
};

const webMultimodalAt = version(webMultimodalSince);

export const supportsWebMultimodal = (contract: Version): boolean =>
	compareVersions(contract, webMultimodalAt) >= 0;

export const projectMessageForLegacyWeb = (message: Message): Message => {
	const raw = message.images;
	if (raw === undefined || raw.length === 0) return message;
	const compatImages: MessageImage[] = [];
	const omitted: MessageImage[] = [];
	for (const item of raw) {
		if (
			isImageMediaType(item.mediaType) &&
			item.bytes <= imageLimits.maxBytes
		) {
			compatImages.push(item);
		} else {
			omitted.push(item);
		}
	}
	if (omitted.length === 0) return message;
	const notes = omitted
		.map((item) => `[附件：${item.name}（请刷新页面查看）]`)
		.join("\n");
	const body = message.body === "" ? notes : `${message.body}\n${notes}`;
	const { images: _dropped, ...rest } = message;
	return {
		...rest,
		body,
		...(compatImages.length > 0 ? { images: compatImages } : {}),
	};
};

export const readRoomAssetBytes = async ({
	store,
	objectStore,
	deliveryId,
	asset,
}: {
	store: Pick<Store, "imageClaim">;
	objectStore: ObjectStore;
	deliveryId: DeliveryId;
	asset: Pick<MessageImage, "id">;
}): Promise<Uint8Array | undefined> => {
	const claim = await store.imageClaim(deliveryId, asset.id);
	const key =
		claim?.objectKey ?? objectStore.committedKey(deliveryId, asset.id);
	const bytes = await objectStore.readObject(key, {
		deliveryId,
		imageId: asset.id,
	});
	if (bytes !== undefined) return bytes;
	const sha = claim?.sha256;
	if (sha !== undefined && sha !== null) {
		const assetKey = objectStore.assetBlobKey(deliveryId, sha);
		if (assetKey !== key) {
			return objectStore.readObject(assetKey, {
				deliveryId,
				imageId: asset.id,
			});
		}
	}
	return undefined;
};

export const prepareServerRunAttachments = async ({
	store,
	objectStore,
	deliveryId,
	executionWs,
	model,
	trigger,
	history,
	signal,
}: {
	store: Pick<Store, "imageClaim">;
	objectStore: ObjectStore;
	deliveryId: DeliveryId;
	executionWs: ExecutionWorkspace;
	model: AgentModel;
	trigger: readonly MessageImage[];
	history: readonly MessageImage[];
	signal?: AbortSignal;
}): Promise<ReturnType<typeof stageImageFiles>> => {
	const plan = planAttachmentDelivery({
		runner: "claude-code",
		model,
		trigger,
		history,
	});
	if (plan.blocked[0] !== undefined) {
		throw new RunnerFailedError({
			reason: "agent",
			detail: blockedDeliverySentence("Claude Code", plan.blocked[0]),
		});
	}

	const requiredStageIds = new Set(
		plan.workspaceStaged
			.filter((entry) => entry.reason === "large-text")
			.map((entry) => entry.attachment.id),
	);
	if (plan.workspaceStaged.length > 0) {
		const stagedAssets = await Promise.all(
			plan.workspaceStaged.map(async ({ attachment }) => {
				const claim = await store.imageClaim(deliveryId, attachment.id);
				return claim?.sha256 != null
					? { ...attachment, sha256: claim.sha256 }
					: attachment;
			}),
		);
		await stageChatAssets({
			executionWs,
			assets: stagedAssets,
			fetchBytes: async (asset) => {
				const bytes = await readRoomAssetBytes({
					store,
					objectStore,
					deliveryId,
					asset,
				});
				if (bytes === undefined && requiredStageIds.has(asset.id)) {
					throw new RunnerFailedError({
						reason: "agent",
						detail: "这条消息里的附件读不出来，所以没有运行。",
					});
				}
				return bytes;
			},
			modePolicy: "private",
			skipMissing: true,
			signal,
		});
	}

	if (plan.nativeInline.length === 0) return undefined;
	const files = [];
	for (const { attachment } of plan.nativeInline) {
		const bytes = await readRoomAssetBytes({
			store,
			objectStore,
			deliveryId,
			asset: attachment,
		});
		if (bytes === undefined) {
			throw new RunnerFailedError({
				reason: "agent",
				detail: "这条消息里的附件读不出来，所以没有运行。",
			});
		}
		files.push({
			id: attachment.id,
			name: attachment.name,
			mediaType: attachment.mediaType,
			bytes,
		});
	}
	return stageImageFiles(files);
};

export const prepareLegacyServerRunAttachments = async ({
	dataDir,
	deliveryId,
	executionWs,
	model,
	trigger,
	history,
	signal,
}: {
	dataDir: string | undefined;
	deliveryId: DeliveryId;
	executionWs: ExecutionWorkspace;
	model: AgentModel;
	trigger: readonly MessageImage[];
	history: readonly MessageImage[];
	signal?: AbortSignal;
}): Promise<ReturnType<typeof stageImageFiles>> => {
	const plan = planAttachmentDelivery({
		runner: "claude-code",
		model,
		trigger,
		history,
	});
	if (plan.blocked[0] !== undefined) {
		throw new RunnerFailedError({
			reason: "agent",
			detail: blockedDeliverySentence("Claude Code", plan.blocked[0]),
		});
	}
	const requiredStageIds = new Set(
		plan.workspaceStaged
			.filter((entry) => entry.reason === "large-text")
			.map((entry) => entry.attachment.id),
	);
	if (plan.workspaceStaged.length > 0) {
		await stageChatAssets({
			executionWs,
			assets: plan.workspaceStaged.map((entry) => entry.attachment),
			fetchBytes: async (asset) => {
				const stored =
					dataDir === undefined
						? undefined
						: readImage(dataDir, deliveryId, asset.id);
				if (stored === undefined && requiredStageIds.has(asset.id)) {
					throw new RunnerFailedError({
						reason: "agent",
						detail: "这条消息里的附件读不出来，所以没有运行。",
					});
				}
				return stored?.bytes;
			},
			modePolicy: "private",
			skipMissing: true,
			signal,
		});
	}
	if (plan.nativeInline.length === 0) return undefined;
	const files = [];
	for (const { attachment: image } of plan.nativeInline) {
		const stored =
			dataDir === undefined
				? undefined
				: readImage(dataDir, deliveryId, image.id);
		if (stored === undefined) {
			throw new RunnerFailedError({
				reason: "agent",
				detail: "这条消息里的附件读不出来，所以没有运行。",
			});
		}
		files.push({
			id: image.id,
			name: image.name,
			mediaType: stored.image.mediaType,
			bytes: stored.bytes,
		});
	}
	return stageImageFiles(files);
};
