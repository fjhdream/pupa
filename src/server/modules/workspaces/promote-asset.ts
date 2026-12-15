import type { Hono } from "hono";
import type { EventBody } from "../../../../packages/contract/src/events.ts";
import {
	type DeliveryId,
	ImageId,
	type MemberId,
	newId,
} from "../../../../packages/contract/src/ids.ts";
import {
	PromoteImageRequest,
	type UploadedArtifact,
	webApi,
} from "../../../../packages/contract/src/web-api.ts";
import {
	ArtifactName,
	cleanArtifactName,
	type RoomArtifact,
	type Sha256,
} from "../../../../packages/contract/src/workspaces.ts";
import { type Gate, mount, notFound, withBody } from "../../http.ts";
import {
	type ObjectStore,
	promoteCommittedClaim,
	readImage,
	sha256OfBytes,
	sha256OfStream,
} from "../images/index.ts";
import type { Seat } from "../rooms/index.ts";
import {
	artifactRowToRoomArtifact,
	type RoomTransactionRunner,
} from "./server-workspace.ts";
import type { WorkspacesStore } from "./store.ts";

export const promoteImageToArtifact = async ({
	store,
	objectStore,
	dataDir,
	append,
	inTransaction,
	deliveryId,
	imageId,
	memberId,
	name,
	summary,
	nowIso,
}: {
	store: WorkspacesStore;
	objectStore: ObjectStore;
	dataDir: string;
	append: (events: readonly EventBody[]) => Promise<unknown>;
	inTransaction?: RoomTransactionRunner;
	deliveryId: DeliveryId;
	imageId: ImageId;
	memberId: MemberId;
	name?: string;
	summary?: string;
	nowIso: string;
}): Promise<RoomArtifact | undefined> => {
	if (!(await store.hasImageRef(deliveryId, imageId))) return undefined;

	const claim = await store.imageClaim(deliveryId, imageId);
	let objectKey: string;
	let sha256: Sha256;
	let mediaType: string;
	let bytes: number;
	let defaultName: string;

	if (claim !== undefined) {
		mediaType = claim.mediaType;
		bytes = claim.bytes;
		defaultName = claim.name;
		if (claim.sha256 !== null) {
			sha256 = claim.sha256;
		} else {
			const stream = await objectStore.streamObject(claim.objectKey);
			let computed: Sha256 | undefined;
			if (stream !== undefined) {
				computed = await sha256OfStream(stream.body);
			} else {
				const raw = await objectStore.readObject(claim.objectKey, {
					deliveryId,
					imageId,
				});
				if (raw !== undefined) computed = sha256OfBytes(raw);
			}
			if (computed === undefined) return undefined;
			sha256 = computed;
		}
		const canonicalKey = objectStore.assetBlobKey(deliveryId, sha256);
		if (claim.objectKey === canonicalKey) {
			objectKey = canonicalKey;
			if (claim.sha256 === null) {
				await store.updateImageClaimContent(
					deliveryId,
					imageId,
					canonicalKey,
					sha256,
				);
			}
		} else if (
			claim.objectKey.startsWith("staging/") ||
			claim.objectKey.startsWith("committed/")
		) {
			const promoted = await promoteCommittedClaim({
				store,
				objectStore,
				deliveryId,
				imageId,
				stagingKey: claim.objectKey,
				sha256,
			});
			if (promoted) {
				objectKey = canonicalKey;
			} else if (
				(await objectStore.inspectObject(canonicalKey, 1)) !== undefined
			) {
				objectKey = canonicalKey;
			} else {
				return undefined;
			}
		} else {
			objectKey = claim.objectKey;
			if (claim.sha256 === null) {
				await store.updateImageClaimContent(
					deliveryId,
					imageId,
					objectKey,
					sha256,
				);
			}
		}
	} else {
		const legacy = readImage(dataDir, deliveryId, imageId);
		if (legacy === undefined) return undefined;
		mediaType = legacy.image.mediaType;
		bytes = legacy.image.bytes;
		defaultName = legacy.image.name;
		sha256 = sha256OfBytes(legacy.bytes);
		objectKey = objectStore.assetBlobKey(deliveryId, sha256);
		if ((await objectStore.inspectObject(objectKey, 1)) === undefined) {
			await objectStore.putObject(objectKey, legacy.bytes, mediaType);
		}
	}

	const cleanName = ArtifactName.parse(cleanArtifactName(name ?? defaultName));
	const trimmedSummary = summary?.trim();
	const runTx: RoomTransactionRunner =
		inTransaction ??
		((work) => store.transaction(deliveryId, () => work(append)));
	return runTx(async (txAppend) => {
		const row = await store.insertRoomArtifact({
			id: newId.artifact(),
			deliveryId,
			lineageKey: cleanName,
			name: cleanName,
			mediaType,
			bytes,
			sha256,
			objectKey,
			createdBy: memberId,
			runId: null,
			workspaceId: null,
			...(trimmedSummary === undefined || trimmedSummary === ""
				? {}
				: { summary: trimmedSummary }),
			createdAt: nowIso,
		});
		const artifact = artifactRowToRoomArtifact(row);
		await txAppend([{ kind: "artifact.published", artifact }]);
		return artifact;
	});
};

export const mountPromoteImageRoute = (
	app: Hono,
	{
		store,
		objectStore,
		dataDir,
		seated,
	}: {
		store: WorkspacesStore;
		objectStore: ObjectStore;
		dataDir: string;
		seated: Gate<[Seat]>;
	},
) => {
	mount(
		app,
		webApi.promoteImage,
		withBody(seated, PromoteImageRequest, async (c, body, { room, member }) => {
			const imageId = ImageId.safeParse(c.req.param("imageId"));
			if (!imageId.success) return notFound(c);
			const artifact = await promoteImageToArtifact({
				store,
				objectStore,
				dataDir,
				append: (events) => room.append(events),
				inTransaction: (work) =>
					room.transaction(() => work((events) => room.append(events))),
				deliveryId: room.delivery.id,
				imageId: imageId.data,
				memberId: member.id,
				name: body.name,
				summary: body.summary,
				nowIso: new Date().toISOString(),
			});
			if (artifact === undefined) return notFound(c);
			return c.json({ artifact } satisfies UploadedArtifact, 201);
		}),
	);
};
