import {
	type AttachmentMediaType,
	type AttachmentModality,
	isImageMediaType,
	type MessageImage,
	modalityOf,
} from "@pupa/contract/images.ts";
import { t } from "../../i18n.ts";

const badgeByModality = {
	get image() {
		return t("图片", "Image");
	},
	pdf: "PDF",
	get audio() {
		return t("音频", "Audio");
	},
	get video() {
		return t("视频", "Video");
	},
	get text() {
		return t("文本", "Text");
	},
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
