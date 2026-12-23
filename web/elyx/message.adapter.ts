import type { Message } from "@pupa/contract/events.ts";
import type { ImageId } from "@pupa/contract/ids.ts";
import type {
	AttachmentMediaType,
	MessageImage,
} from "@pupa/contract/images.ts";
import type { DraftImage } from "../src/features/attachments/AttachTray.tsx";
import { ids, person, writer } from "./samples.ts";

type FileType = "image" | "pdf" | "audio" | "video" | "text";

const mediaTypes: Record<FileType, AttachmentMediaType> = {
	image: "image/png",
	pdf: "application/pdf",
	audio: "audio/mpeg",
	video: "video/mp4",
	text: "text/markdown",
};

function imageId(index: number) {
	return `img_${String(index).padStart(16, "0")}` as ImageId;
}

/** A message. Its author is the person or the agent of memberById. */
export function message({
	author = "person",
	body = "把发布计划改成**两周**，先给我看一版草稿。",
}: {
	author?: "person" | "agent";
	body?: string;
} = {}): Message {
	return {
		id: ids.message("message"),
		authorId: author === "person" ? person : writer,
		body,
		mentions: [],
	};
}

/** A file sent with a message. */
export function attachment(
	{
		name = "发布计划.pdf",
		type = "pdf",
		kilobytes = 240,
	}: {
		name?: string;
		type?: FileType;
		kilobytes?: number;
	} = {},
	index = 0,
): MessageImage {
	return {
		id: imageId(index),
		name,
		mediaType: mediaTypes[type],
		bytes: kilobytes * 1024,
	};
}

/** A file in the composer, before the message is sent. */
export function draftAttachment(
	{
		name = "发布计划.pdf",
		type = "pdf",
		status = "ready",
		reused = false,
	}: {
		name?: string;
		type?: Exclude<FileType, "image">;
		status?: "ready" | "uploading" | "failed";
		reused?: boolean;
	} = {},
	index = 0,
): DraftImage {
	const mediaType = mediaTypes[type];
	const bytes = 240 * 1024;
	const base = { key: `draft-${index}`, name, mediaType, bytes, url: null };
	// Only a retry reads the file, and nothing in a design retries.
	const file = { name, size: bytes, type: mediaType } as File;
	switch (status) {
		case "ready":
			return {
				...base,
				status,
				reused,
				image: { id: imageId(index), name, mediaType, bytes },
			};
		case "uploading":
			return { ...base, status, file, abort: new AbortController() };
		case "failed":
			return { ...base, status, file, error: { kind: "network" } };
		default: {
			const _exhaustive: never = status;
			return _exhaustive;
		}
	}
}
