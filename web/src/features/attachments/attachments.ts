import {
	type AttachmentMediaType,
	type AttachmentModality,
	isImageMediaType,
	type MessageImage,
	modalityOf,
} from "@pupa/contract/images.ts";

const badgeByModality = {
	image: "图片",
	pdf: "PDF",
	audio: "音频",
	video: "视频",
	text: "文本",
} as const satisfies Record<AttachmentModality, string>;

export const modalityBadge = (mediaType: AttachmentMediaType): string =>
	badgeByModality[modalityOf(mediaType)];

export const partitionAttachments = (
	items: readonly MessageImage[],
): {
	photos: readonly MessageImage[];
	files: readonly MessageImage[];
} => {
	const photos: MessageImage[] = [];
	const files: MessageImage[] = [];
	for (const item of items) {
		if (isImageMediaType(item.mediaType)) photos.push(item);
		else files.push(item);
	}
	return { photos, files };
};
