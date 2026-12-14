import { createHash, randomBytes } from "node:crypto";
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
	type AttachmentMediaType,
	cleanImageName,
	imagesOf,
	isImageMediaType,
	MessageImage,
} from "../../../../packages/contract/src/images.ts";
import type { RoomState } from "../../../../packages/contract/src/room.ts";
import { Sha256 } from "../../../../packages/contract/src/workspaces.ts";
import type { ImageClaimRecord } from "./rows.ts";

export const sha256OfBytes = (bytes: Uint8Array): Sha256 =>
	Sha256.parse(createHash("sha256").update(bytes).digest("hex"));

export const sha256OfStream = async (
	stream: ReadableStream<Uint8Array>,
): Promise<Sha256> => {
	const hash = createHash("sha256");
	const reader = stream.getReader();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value !== undefined) hash.update(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Sha256.parse(hash.digest("hex"));
};

export const claimToMessageImage = (claim: ImageClaimRecord): MessageImage =>
	MessageImage.parse({
		id: claim.id,
		name: claim.name,
		mediaType: claim.mediaType,
		bytes: claim.bytes,
		...(claim.sha256 === null ? {} : { sha256: claim.sha256 }),
	});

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

const quicktimeAtoms = new Set(["ftyp", "moov", "mdat", "wide", "free"]);

const utf8TextValid = (bytes: Uint8Array, prefix: boolean): boolean => {
	if (bytes.byteLength === 0 || bytes.includes(0)) return false;
	let end = bytes.byteLength;
	if (prefix) {
		let start = end - 1;
		while (
			start > 0 &&
			end - start < 4 &&
			((bytes[start] ?? 0) & 0xc0) === 0x80
		) {
			start -= 1;
		}
		const lead = bytes[start] ?? 0;
		const expected =
			(lead & 0x80) === 0
				? 1
				: (lead & 0xe0) === 0xc0
					? 2
					: (lead & 0xf0) === 0xe0
						? 3
						: (lead & 0xf8) === 0xf0
							? 4
							: 0;
		if (expected > 1 && end - start < expected && start > 0) {
			end = start;
		}
	}
	try {
		new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end));
		return true;
	} catch {
		return false;
	}
};

export const magicMatches = (
	mediaType: AttachmentMediaType,
	bytes: Uint8Array,
	options?: { prefix?: boolean },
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
			return (
				bytes.byteLength >= 12 &&
				ascii(bytes, 0, 4) === "RIFF" &&
				ascii(bytes, 8, 12) === "WEBP"
			);
		case "application/pdf":
			return bytes.byteLength >= 5 && ascii(bytes, 0, 5) === "%PDF-";
		case "audio/wav":
			return (
				bytes.byteLength >= 12 &&
				ascii(bytes, 0, 4) === "RIFF" &&
				ascii(bytes, 8, 12) === "WAVE"
			);
		case "audio/mpeg":
			return (
				(bytes.byteLength >= 3 && ascii(bytes, 0, 3) === "ID3") ||
				(bytes.byteLength >= 2 &&
					bytes[0] === 0xff &&
					((bytes[1] ?? 0) & 0xe0) === 0xe0)
			);
		case "audio/ogg":
			return bytes.byteLength >= 4 && ascii(bytes, 0, 4) === "OggS";
		case "audio/mp4":
		case "video/mp4":
			return bytes.byteLength >= 8 && ascii(bytes, 4, 8) === "ftyp";
		case "audio/flac":
			return bytes.byteLength >= 4 && ascii(bytes, 0, 4) === "fLaC";
		case "audio/aac":
			return (
				(bytes.byteLength >= 4 && ascii(bytes, 0, 4) === "ADIF") ||
				(bytes.byteLength >= 2 &&
					bytes[0] === 0xff &&
					((bytes[1] ?? 0) & 0xf6) === 0xf0)
			);
		case "audio/webm":
		case "video/webm":
			return signature(bytes, [0x1a, 0x45, 0xdf, 0xa3]);
		case "video/quicktime":
			return bytes.byteLength >= 8 && quicktimeAtoms.has(ascii(bytes, 4, 8));
		case "text/plain":
		case "text/markdown":
		case "text/csv":
		case "application/json":
			return utf8TextValid(bytes, options?.prefix === true);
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
): Record<string, string> => ({
	"content-type": image.mediaType,
	"x-content-type-options": "nosniff",
	"content-disposition": contentDispositionInline(image.name),
	"cache-control": "private",
	...(isImageMediaType(image.mediaType)
		? {}
		: { "content-security-policy": "sandbox" }),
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
