import { z } from "zod";
import { ImageId, MessageId } from "../../../../packages/contract/src/ids.ts";
import { MessageImage } from "../../../../packages/contract/src/images.ts";
import type { Store, StoreSql } from "../../store.ts";
import { DurableRunRow, durableRunColumns } from "../runs/rows.ts";
import { completingLeaseExpired, ImageClaimRow } from "./rows.ts";

const imageClaimColumns =
	"id, delivery_id, uploader_id, name, media_type, bytes, object_key, status, created_at, expires_at, message_id, sha256";

export const imagesStoreOver = ({
	query,
	one,
	many,
	changed,
	transaction,
}: StoreSql): Pick<
	Store,
	| "hasImageRef"
	| "insertImageClaim"
	| "claimPendingImageCompletion"
	| "releasePendingImageCompletion"
	| "deletePendingImageClaim"
	| "markImageClaimStaged"
	| "imageClaim"
	| "bindImageClaimToMessage"
	| "deleteUnboundImageClaim"
	| "expiredImageClaims"
	| "unpromotedCommittedImageClaims"
	| "updateImageClaimObjectKey"
	| "updateImageClaimContent"
	| "deleteExpiredImageClaim"
	| "jobImageAccess"
> => ({
	hasImageRef: async (deliveryId, imageId) =>
		(await one(
			"SELECT image_id FROM room_image_refs WHERE delivery_id = $1 AND image_id = $2",
			[deliveryId, imageId],
			(row) => z.object({ image_id: ImageId }).parse(row).image_id,
		)) !== undefined,
	insertImageClaim: async (claim) => {
		await query(
			`INSERT INTO image_claims (
				id, delivery_id, uploader_id, name, media_type, bytes, object_key, status, created_at, expires_at, message_id, sha256
			) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, $11)`,
			[
				claim.id,
				claim.deliveryId,
				claim.uploaderId,
				claim.name,
				claim.mediaType,
				claim.bytes,
				claim.objectKey,
				claim.status,
				claim.createdAt,
				claim.expiresAt,
				claim.sha256 ?? null,
			],
		);
	},
	claimPendingImageCompletion: (
		deliveryId,
		imageId,
		expectedObjectKey,
		completingObjectKey,
		nowMs = Date.now(),
	) =>
		transaction(deliveryId, async () => {
			const existing = await one(
				`SELECT status, object_key
				FROM image_claims
				WHERE delivery_id = $1 AND id = $2`,
				[deliveryId, imageId],
				(row) =>
					z.object({ status: z.string(), object_key: z.string() }).parse(row),
			);
			if (existing === undefined || existing.status !== "pending") {
				return false;
			}
			if (
				existing.object_key !== expectedObjectKey &&
				!completingLeaseExpired(existing.object_key, deliveryId, imageId, nowMs)
			) {
				return false;
			}
			return changed(
				`UPDATE image_claims
				SET object_key = $3
				WHERE delivery_id = $1 AND id = $2 AND status = 'pending' AND object_key = $4`,
				[deliveryId, imageId, completingObjectKey, existing.object_key],
			);
		}),
	releasePendingImageCompletion: (
		deliveryId,
		imageId,
		completingObjectKey,
		restoredObjectKey,
	) =>
		changed(
			`UPDATE image_claims
			SET object_key = $4
			WHERE delivery_id = $1 AND id = $2 AND status = 'pending' AND object_key = $3`,
			[deliveryId, imageId, completingObjectKey, restoredObjectKey],
		),
	deletePendingImageClaim: (deliveryId, imageId) =>
		changed(
			"DELETE FROM image_claims WHERE delivery_id = $1 AND id = $2 AND status = 'pending'",
			[deliveryId, imageId],
		),
	markImageClaimStaged: (
		deliveryId,
		imageId,
		objectKey,
		expectedPendingKey,
		sha256,
	) =>
		one(
			expectedPendingKey === undefined
				? `UPDATE image_claims
					SET status = CASE WHEN status = 'committed' THEN 'committed' ELSE 'staged' END,
						object_key = COALESCE($3, object_key),
						sha256 = COALESCE($4, sha256)
					WHERE id = $1 AND delivery_id = $2
					RETURNING ${imageClaimColumns}`
				: `UPDATE image_claims
					SET status = CASE WHEN status = 'committed' THEN 'committed' ELSE 'staged' END,
						object_key = COALESCE($3, object_key),
						sha256 = COALESCE($5, sha256)
					WHERE id = $1 AND delivery_id = $2 AND (status = 'committed' OR (status = 'pending' AND object_key = $4))
					RETURNING ${imageClaimColumns}`,
			expectedPendingKey === undefined
				? [imageId, deliveryId, objectKey ?? null, sha256 ?? null]
				: [
						imageId,
						deliveryId,
						objectKey ?? null,
						expectedPendingKey,
						sha256 ?? null,
					],
			(row) => ImageClaimRow.parse(row),
		),
	imageClaim: (deliveryId, imageId) =>
		one(
			`SELECT ${imageClaimColumns}
			FROM image_claims
			WHERE delivery_id = $1 AND id = $2`,
			[deliveryId, imageId],
			(row) => ImageClaimRow.parse(row),
		),
	bindImageClaimToMessage: ({ deliveryId, imageId, messageId, nowIso }) =>
		one(
			`UPDATE image_claims
			SET status = 'committed', expires_at = NULL, message_id = $3
			WHERE delivery_id = $1
			  AND id = $2
			  AND status = 'staged'
			  AND message_id IS NULL
			  AND (expires_at IS NULL OR expires_at > $4)
			RETURNING ${imageClaimColumns}`,
			[deliveryId, imageId, messageId, nowIso],
			(row) => ImageClaimRow.parse(row),
		),
	deleteUnboundImageClaim: async (deliveryId, imageId) =>
		transaction(deliveryId, async () => {
			const bound = await one(
				"SELECT image_id FROM room_image_refs WHERE delivery_id = $1 AND image_id = $2",
				[deliveryId, imageId],
				(row) => z.object({ image_id: ImageId }).parse(row).image_id,
			);
			if (bound !== undefined) return { kind: "bound" as const };
			const deleted = await one(
				`DELETE FROM image_claims
				WHERE delivery_id = $1 AND id = $2 AND status != 'committed' AND message_id IS NULL
				RETURNING object_key`,
				[deliveryId, imageId],
				(row) => z.object({ object_key: z.string() }).parse(row).object_key,
			);
			if (deleted !== undefined) {
				return { kind: "deleted" as const, objectKey: deleted };
			}
			const recheckBound = await one(
				"SELECT image_id FROM room_image_refs WHERE delivery_id = $1 AND image_id = $2",
				[deliveryId, imageId],
				(row) => z.object({ image_id: ImageId }).parse(row).image_id,
			);
			if (recheckBound !== undefined) return { kind: "bound" as const };
			const claim = await one(
				"SELECT status, message_id FROM image_claims WHERE delivery_id = $1 AND id = $2",
				[deliveryId, imageId],
				(row) =>
					z
						.object({
							status: z.string(),
							message_id: z.string().nullable(),
						})
						.parse(row),
			);
			if (
				claim !== undefined &&
				(claim.status === "committed" || claim.message_id !== null)
			) {
				return { kind: "bound" as const };
			}
			return { kind: "missing" as const };
		}),
	expiredImageClaims: (nowIso, limit) =>
		many(
			`SELECT ${imageClaimColumns}
			FROM image_claims
			WHERE status != 'committed' AND expires_at IS NOT NULL AND expires_at <= $1
			ORDER BY expires_at ASC
			LIMIT $2`,
			[nowIso, limit],
			(row) => ImageClaimRow.parse(row),
		),
	// In random order: a claim whose object is gone stays in this list, and
	// enough of them at its head would keep every newer claim out.
	unpromotedCommittedImageClaims: (limit) =>
		many(
			`SELECT ${imageClaimColumns}
			FROM image_claims
			WHERE status = 'committed' AND (object_key LIKE 'staging/%' OR object_key LIKE 'committed/%')
			ORDER BY random()
			LIMIT $1`,
			[limit],
			(row) => ImageClaimRow.parse(row),
		),
	updateImageClaimObjectKey: (deliveryId, imageId, objectKey) =>
		changed(
			"UPDATE image_claims SET object_key = $3 WHERE delivery_id = $1 AND id = $2",
			[deliveryId, imageId, objectKey],
		),
	updateImageClaimContent: (deliveryId, imageId, objectKey, sha256) =>
		changed(
			"UPDATE image_claims SET object_key = $3, sha256 = $4 WHERE delivery_id = $1 AND id = $2",
			[deliveryId, imageId, objectKey, sha256],
		),
	deleteExpiredImageClaim: (deliveryId, imageId, nowIso) =>
		transaction(deliveryId, async () => {
			const bound = await one(
				"SELECT image_id FROM room_image_refs WHERE delivery_id = $1 AND image_id = $2",
				[deliveryId, imageId],
				(row) => z.object({ image_id: ImageId }).parse(row).image_id,
			);
			if (bound !== undefined) return undefined;
			return one(
				`DELETE FROM image_claims
				WHERE delivery_id = $1
				  AND id = $2
				  AND status != 'committed'
				  AND message_id IS NULL
				  AND expires_at IS NOT NULL
				  AND expires_at <= $3
				RETURNING object_key`,
				[deliveryId, imageId, nowIso],
				(row) => z.object({ object_key: z.string() }).parse(row).object_key,
			);
		}),
	jobImageAccess: async (runId, imageId, machineId) => {
		const run = await one(
			`SELECT ${durableRunColumns} FROM durable_runs WHERE id = $1`,
			[runId],
			(row) => DurableRunRow.parse(row),
		);
		if (
			run === undefined ||
			run.hostKind !== "machine" ||
			run.machineId !== machineId
		) {
			return undefined;
		}
		const ref = await one(
			`SELECT message_id FROM room_image_refs
			WHERE delivery_id = $1 AND image_id = $2`,
			[run.deliveryId, imageId],
			(row) => z.object({ message_id: MessageId }).parse(row).message_id,
		);
		if (ref === undefined) return undefined;
		const claim = await one(
			`SELECT ${imageClaimColumns}
			FROM image_claims
			WHERE delivery_id = $1 AND id = $2`,
			[run.deliveryId, imageId],
			(row) => ImageClaimRow.parse(row),
		);
		if (claim !== undefined) {
			return {
				deliveryId: run.deliveryId,
				image: MessageImage.parse({
					id: claim.id,
					name: claim.name,
					mediaType: claim.mediaType,
					bytes: claim.bytes,
				}),
				objectKey: claim.objectKey,
				...(claim.sha256 === null ? {} : { sha256: claim.sha256 }),
			};
		}
		const jobImage =
			run.job?.images?.find((candidate) => candidate.id === imageId) ??
			run.job?.historyImages?.find((candidate) => candidate.id === imageId);
		if (jobImage !== undefined) {
			const jobSha = run.job?.imageHashes?.[imageId];
			return {
				deliveryId: run.deliveryId,
				image: jobImage,
				objectKey: undefined,
				...(jobSha === undefined ? {} : { sha256: jobSha }),
			};
		}
		return undefined;
	},
});
