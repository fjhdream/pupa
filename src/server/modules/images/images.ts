import { randomBytes } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type {
	DeliveryId,
	ImageId,
} from "../../../../packages/contract/src/ids.ts";
import {
	cleanImageName,
	type ImageMediaType,
	imagesOf,
	MessageImage,
} from "../../../../packages/contract/src/images.ts";
import type { RoomState } from "../../../../packages/contract/src/room.ts";

const sidecarOf = (file: string) => `${file}.json`;

export const imageFile = (
	dataDir: string,
	deliveryId: DeliveryId,
	imageId: ImageId,
) => join(dataDir, "images", deliveryId, imageId);

const signature = (bytes: Uint8Array, pattern: readonly number[]) =>
	pattern.every((byte, index) => bytes[index] === byte);

const ascii = (bytes: Uint8Array, start: number, end: number) =>
	new TextDecoder().decode(bytes.subarray(start, end));

export const magicMatches = (
	mediaType: ImageMediaType,
	bytes: Uint8Array,
): boolean => {
	switch (mediaType) {
		case "image/jpeg":
			return signature(bytes, [0xff, 0xd8, 0xff]);
		case "image/png":
			return signature(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		case "image/gif": {
			const head = ascii(bytes, 0, 6);
			return head === "GIF87a" || head === "GIF89a";
		}
		case "image/webp":
			return ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP";
		default: {
			const _exhaustive: never = mediaType;
			return _exhaustive;
		}
	}
};

export const referencedImageIds = (state: RoomState): ReadonlySet<string> => {
	const ids = new Set<string>();
	for (const item of state.items) {
		if (item.kind !== "message") continue;
		for (const image of imagesOf(item.message)) ids.add(image.id);
	}
	return ids;
};

export const contentDispositionInline = (name: string) => {
	const cleaned = cleanImageName(name);
	const asciiName = cleaned.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "");
	return `inline; filename="${asciiName === "" ? "image" : asciiName}"; filename*=UTF-8''${encodeURIComponent(cleaned)}`;
};

export const imageResponseHeaders = (
	image: Pick<MessageImage, "name" | "mediaType">,
) => ({
	"content-type": image.mediaType,
	"x-content-type-options": "nosniff",
	"content-disposition": contentDispositionInline(image.name),
	"cache-control": "private",
});

export const writeImage = (
	dataDir: string,
	deliveryId: DeliveryId,
	image: MessageImage,
	bytes: Uint8Array,
) => {
	const file = imageFile(dataDir, deliveryId, image.id);
	mkdirSync(join(dataDir, "images", deliveryId), { recursive: true });
	const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
	writeFileSync(temp, bytes, { mode: 0o600 });
	renameSync(temp, file);
	const sidecar = sidecarOf(file);
	const sidecarTemp = `${sidecar}.tmp`;
	writeFileSync(
		sidecarTemp,
		JSON.stringify({
			name: image.name,
			mediaType: image.mediaType,
			bytes: image.bytes,
		}),
		{ mode: 0o600 },
	);
	renameSync(sidecarTemp, sidecar);
};

export const readImage = (
	dataDir: string,
	deliveryId: DeliveryId,
	imageId: ImageId,
): { image: MessageImage; bytes: Buffer } | undefined => {
	const file = imageFile(dataDir, deliveryId, imageId);
	try {
		const payload: unknown = JSON.parse(readFileSync(sidecarOf(file), "utf8"));
		const bytes = readFileSync(file);
		const image = MessageImage.safeParse(
			payload !== null && typeof payload === "object"
				? { ...payload, id: imageId }
				: undefined,
		);
		if (!image.success || image.data.bytes !== bytes.byteLength)
			return undefined;
		return { image: image.data, bytes };
	} catch {
		return undefined;
	}
};

export const removeImage = (
	dataDir: string,
	deliveryId: DeliveryId,
	imageId: ImageId,
) => {
	const file = imageFile(dataDir, deliveryId, imageId);
	rmSync(file, { force: true });
	rmSync(sidecarOf(file), { force: true });
};
