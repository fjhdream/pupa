import { setTimeout as sleep } from "node:timers/promises";
import {
	type MessageImage,
	maxBytesForMediaType,
	modalityOf,
} from "../../../../packages/contract/src/images.ts";
import {
	claimToMessageImage,
	magicMatches,
	type ObjectStore,
	sha256OfStream,
} from "../images/index.ts";
import type { RoomsStore } from "./store.ts";

type ImageClaim = NonNullable<Awaited<ReturnType<RoomsStore["imageClaim"]>>>;

export type RefusedUpload =
	| { kind: "missing" }
	| { kind: "too-large"; maxBytes: number }
	| { kind: "wrong-type" };

export type CompletedUpload =
	| { kind: "done"; image: MessageImage }
	| { kind: "gone" }
	| { kind: "busy" }
	| RefusedUpload;

interface UploadStores {
	store: RoomsStore;
	objectStore: ObjectStore;
}

interface UploadKeys {
	staging: string;
	completing: string;
	committed: string;
}

function done(claim: ImageClaim): CompletedUpload {
	return { kind: "done", image: claimToMessageImage(claim) };
}

async function waitForOtherCompletion(
	store: RoomsStore,
	{ deliveryId, id }: ImageClaim,
): Promise<CompletedUpload> {
	const deadline = Date.now() + 2_000;
	while (Date.now() < deadline) {
		const latest = await store.imageClaim(deliveryId, id);
		if (latest === undefined) return { kind: "gone" };
		if (latest.status !== "pending") return done(latest);
		await sleep(10);
	}
	return { kind: "busy" };
}

async function refusalOf(
	objectStore: ObjectStore,
	claim: ImageClaim,
	committedKey: string,
): Promise<RefusedUpload | undefined> {
	const inspectBytes = modalityOf(claim.mediaType) === "text" ? 512 : 16;
	const head = await objectStore.inspectObject(committedKey, inspectBytes);
	if (head === undefined) return { kind: "missing" };
	const maxBytes = maxBytesForMediaType(claim.mediaType);
	if (head.bytes > maxBytes) return { kind: "too-large", maxBytes };
	const matches =
		head.bytes === claim.bytes &&
		magicMatches(claim.mediaType, head.headerBytes, {
			prefix: head.headerBytes.byteLength < head.bytes,
		});
	return matches ? undefined : { kind: "wrong-type" };
}

async function commitUpload(
	{ store, objectStore }: UploadStores,
	claim: ImageClaim,
	keys: UploadKeys,
): Promise<CompletedUpload> {
	const { deliveryId, id } = claim;
	async function drop(key: string) {
		await objectStore.deleteObject(key).catch(() => undefined);
	}
	if (!(await objectStore.copyObject(keys.staging, keys.committed))) {
		await store.releasePendingImageCompletion(
			deliveryId,
			id,
			keys.completing,
			keys.staging,
		);
		return { kind: "missing" };
	}
	const refusal = await refusalOf(objectStore, claim, keys.committed);
	if (refusal !== undefined) {
		await drop(keys.committed);
		await drop(keys.staging);
		await store.deletePendingImageClaim(deliveryId, id);
		return refusal;
	}
	const stream = await objectStore.streamObject(keys.committed);
	const sha256 =
		stream === undefined ? undefined : await sha256OfStream(stream.body);
	const staged = await store.markImageClaimStaged(
		deliveryId,
		id,
		keys.committed,
		keys.completing,
		sha256,
	);
	if (staged === undefined) {
		const latest = await store.imageClaim(deliveryId, id);
		if (latest === undefined) await drop(keys.committed);
		return latest === undefined || latest.status === "pending"
			? { kind: "gone" }
			: done(latest);
	}
	if (keys.staging !== keys.committed) await drop(keys.staging);
	return done(staged);
}

export async function completeUpload(
	stores: UploadStores,
	claim: ImageClaim,
): Promise<CompletedUpload> {
	if (claim.status !== "pending") return done(claim);
	const { store, objectStore } = stores;
	const { deliveryId, id } = claim;
	const nowMs = Date.now();
	const keys: UploadKeys = {
		staging: objectStore.stagingKey(deliveryId, id),
		completing: `staging/${deliveryId}/completing_${nowMs + 15_000}_${id}`,
		committed: objectStore.committedKey(deliveryId, id),
	};
	const won = await store.claimPendingImageCompletion(
		deliveryId,
		id,
		keys.staging,
		keys.completing,
		nowMs,
	);
	if (!won) return waitForOtherCompletion(store, claim);
	try {
		return await commitUpload(stores, claim, keys);
	} catch (error) {
		await store
			.releasePendingImageCompletion(
				deliveryId,
				id,
				keys.completing,
				keys.staging,
			)
			.catch(() => undefined);
		throw error;
	}
}
