import { z } from "zod";
import {
	DeliveryId,
	ImageId,
	MemberId,
	MessageId,
} from "../../../../packages/contract/src/ids.ts";
import { AttachmentMediaType } from "../../../../packages/contract/src/images.ts";
import { Sha256 } from "../../../../packages/contract/src/workspaces.ts";
export type ImageClaimStatus = "pending" | "staged" | "committed";

export type ImageClaimRecord = {
	id: ImageId;
	deliveryId: DeliveryId;
	uploaderId: MemberId;
	name: string;
	mediaType: AttachmentMediaType;
	bytes: number;
	objectKey: string;
	status: ImageClaimStatus;
	createdAt: string;
	expiresAt: string | null;
	messageId: MessageId | null;
	sha256: Sha256 | null;
};

export type ImageClaimInsert = {
	id: ImageId;
	deliveryId: DeliveryId;
	uploaderId: MemberId;
	name: string;
	mediaType: AttachmentMediaType;
	bytes: number;
	objectKey: string;
	status: ImageClaimStatus;
	createdAt: string;
	expiresAt: string | null;
	sha256?: Sha256 | null;
};

export const ImageClaimRow = z
	.object({
		id: ImageId,
		delivery_id: DeliveryId,
		uploader_id: MemberId,
		name: z.string(),
		media_type: AttachmentMediaType,
		bytes: z.number(),
		object_key: z.string(),
		status: z.enum(["pending", "staged", "committed"]),
		created_at: z.string(),
		expires_at: z.string().nullable(),
		message_id: z.string().nullable(),
		sha256: z.string().nullable(),
	})
	.transform(
		(row): ImageClaimRecord => ({
			id: row.id,
			deliveryId: row.delivery_id,
			uploaderId: row.uploader_id,
			name: row.name,
			mediaType: row.media_type,
			bytes: row.bytes,
			objectKey: row.object_key,
			status: row.status,
			createdAt: row.created_at,
			expiresAt: row.expires_at,
			messageId:
				row.message_id === null ? null : MessageId.parse(row.message_id),
			sha256: row.sha256 === null ? null : Sha256.parse(row.sha256),
		}),
	);

export const completingLeaseExpired = (
	objectKey: string,
	deliveryId: DeliveryId,
	imageId: ImageId,
	nowMs: number,
): boolean => {
	const prefix = `staging/${deliveryId}/completing_`;
	if (!objectKey.startsWith(prefix)) return false;
	const rest = objectKey.slice(prefix.length);
	if (rest === imageId) return true;
	const sepIdx = rest.indexOf("_");
	if (sepIdx <= 0) return false;
	const untilMs = Number(rest.slice(0, sepIdx));
	const suffixId = rest.slice(sepIdx + 1);
	return suffixId === imageId && Number.isFinite(untilMs) && untilMs <= nowMs;
};
