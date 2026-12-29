import type {
	DeliveryId,
	ImageId,
} from "../../../../packages/contract/src/ids.ts";
import type {
	AttachmentMediaType,
	MessageImage,
} from "../../../../packages/contract/src/images.ts";
import type { ObjectKeys } from "./object-keys.ts";
import type { TransferTicket } from "./transfer-tickets.ts";

export { createDirectoryObjectStore } from "./directory-object-store.ts";
export { createS3ObjectStore } from "./s3-object-store.ts";

export interface PresignedUpload {
	method: "PUT";
	url: string;
	headers: Record<string, string>;
}

export type DownloadResolution =
	| { kind: "redirect"; url: string }
	| { kind: "bytes"; bytes: Uint8Array };

export interface StoredObjectHead {
	bytes: number;
	headerBytes: Uint8Array;
}

export interface ObjectStore extends ObjectKeys {
	readonly kind: "s3" | "directory";
	presignUpload(input: {
		objectKey: string;
		mediaType: AttachmentMediaType;
		bytes: number;
		expiresInSeconds?: number;
	}): Promise<PresignedUpload>;
	presignObjectUpload(input: {
		objectKey: string;
		mediaType: string;
		bytes: number;
		expiresInSeconds?: number;
	}): Promise<PresignedUpload | undefined>;
	presignDownload(input: {
		objectKey: string;
		image: MessageImage;
		deliveryId?: DeliveryId;
		directUrl?: boolean;
		expiresInSeconds?: number;
	}): Promise<DownloadResolution | undefined>;
	presignObjectDownload(input: {
		objectKey: string;
		contentType?: string;
		contentDisposition?: string;
		expiresInSeconds?: number;
	}): Promise<string | undefined>;
	putObject(
		objectKey: string,
		bytes: Uint8Array,
		mediaType: string,
	): Promise<void>;
	inspectObject(
		objectKey: string,
		headBytes?: number,
	): Promise<StoredObjectHead | undefined>;
	readObject(
		objectKey: string,
		fallback?: { deliveryId: DeliveryId; imageId: ImageId },
	): Promise<Uint8Array | undefined>;
	streamObject(
		objectKey: string,
	): Promise<{ body: ReadableStream<Uint8Array>; bytes?: number } | undefined>;
	copyObject(sourceKey: string, targetKey: string): Promise<boolean>;
	deleteObject(objectKey: string): Promise<void>;
	verifyTransferToken?(
		token: string,
		nowMs?: number,
	): TransferTicket | undefined;
	sweepExpiredStaging?(nowMs?: number): Promise<number>;
	close(): Promise<void>;
}
