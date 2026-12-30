import type { DeliveryId, ImageId } from "@pupa/contract/ids.ts";
import {
	attachmentLimits,
	cleanImageName,
	isImageMediaType,
	type MessageImage,
	maxBytesForMediaType,
	normalizeAttachmentMediaType,
} from "@pupa/contract/images.ts";
import { type RefObject, useEffect, useRef, useState } from "react";
import { api } from "../../api.ts";
import type { DraftImage } from "../attachments/index.ts";
import {
	type AttachmentError,
	type DraftDetails,
	unsentDrafts,
} from "./composer-draft.ts";

type Uploading = Extract<DraftImage, { status: "uploading" }>;

function revokeUrl(url: string | null) {
	if (url?.startsWith("blob:")) URL.revokeObjectURL(url);
}

function readyDraft(
	deliveryId: DeliveryId,
	image: MessageImage,
	reused?: boolean,
): DraftImage {
	const { name, mediaType, bytes } = image;
	return {
		key: crypto.randomUUID(),
		name,
		mediaType,
		bytes,
		image,
		reused,
		status: "ready",
		url:
			reused && isImageMediaType(mediaType)
				? api.imageUrl(deliveryId, image.id)
				: null,
	};
}

/** The files of a message being written. `lock` holds them still while it is sent. */
export function useAttachmentDrafts(
	deliveryId: DeliveryId,
	saved: DraftDetails["files"],
	lock: RefObject<boolean>,
) {
	const [draft, setDraft] = useState<DraftImage[]>(() =>
		saved.map((file) =>
			"image" in file
				? readyDraft(deliveryId, file.image, file.reused)
				: {
						...file,
						key: crypto.randomUUID(),
						url: null,
						status: "interrupted",
					},
		),
	);
	// Uploads finish between renders.
	const latest = useRef(draft);
	const [problem, setProblem] = useState<AttachmentError | null>(null);

	useEffect(
		() => () => {
			for (const item of latest.current) {
				if (item.status === "uploading") item.abort.abort();
				revokeUrl(item.url);
			}
		},
		[],
	);

	function replace(next: DraftImage[]) {
		latest.current = next;
		setDraft(next);
	}

	function change(next: DraftImage) {
		replace(
			latest.current.map((item) => (item.key === next.key ? next : item)),
		);
	}

	async function upload(item: Uploading) {
		const { file, abort, ...kept } = item;
		const result = await api.uploadImage(deliveryId, file, abort.signal);
		if (
			abort.signal.aborted ||
			!latest.current.some((existing) => existing.key === kept.key)
		) {
			revokeUrl(kept.url);
			if (result.ok) void api.deleteImage(deliveryId, result.value.image.id);
			return;
		}
		if (!result.ok) {
			const { error } = result;
			change({ ...kept, status: "failed", error, file });
			return;
		}
		const { image } = result.value;
		const { name, mediaType, bytes } = image;
		change({ ...kept, name, mediaType, bytes, status: "ready", image });
	}

	function add(files: readonly File[]) {
		if (lock.current) return;
		let taken = latest.current.length;
		let firstProblem: AttachmentError | undefined;
		const starting: Uploading[] = [];
		for (const file of files) {
			const mediaType = normalizeAttachmentMediaType(file.type, file.name);
			const name = file.name.trim() === "" ? "" : cleanImageName(file.name);
			if (taken >= attachmentLimits.maxCount) {
				firstProblem ??= "count";
				continue;
			}
			if (mediaType === undefined || file.size <= 0) {
				firstProblem ??= {
					name,
					image: mediaType === undefined || isImageMediaType(mediaType),
				};
				continue;
			}
			const maxBytes = maxBytesForMediaType(mediaType);
			if (file.size > maxBytes) {
				firstProblem ??= { name, image: isImageMediaType(mediaType), maxBytes };
				continue;
			}
			taken += 1;
			starting.push({
				key: crypto.randomUUID(),
				name,
				mediaType,
				bytes: file.size,
				url: isImageMediaType(mediaType) ? URL.createObjectURL(file) : null,
				status: "uploading",
				file,
				abort: new AbortController(),
			});
		}
		setProblem(firstProblem ?? null);
		if (starting.length === 0) return;
		replace([...latest.current, ...starting]);
		for (const item of starting) {
			void upload(item);
		}
	}

	function retry(failed: Extract<DraftImage, { status: "failed" }>) {
		if (lock.current) return;
		const { error, ...kept } = failed;
		const next: Uploading = {
			...kept,
			status: "uploading",
			abort: new AbortController(),
		};
		change(next);
		void upload(next);
	}

	/** Adds a file the room already has. Says whether the message now has it. */
	function cite(image: MessageImage) {
		if (lock.current) return false;
		const has = latest.current.some(
			(item) => item.status === "ready" && item.image.id === image.id,
		);
		if (has) return true;
		if (latest.current.length >= attachmentLimits.maxCount) {
			setProblem("count");
			return false;
		}
		setProblem(null);
		replace([...latest.current, readyDraft(deliveryId, image, true)]);
		return true;
	}

	function drop(items: readonly DraftImage[]) {
		for (const item of items) {
			revokeUrl(item.url);
		}
		const keys = new Set(items.map((item) => item.key));
		replace(unsentDrafts(latest.current, keys));
	}

	/** `sent` keeps the stored file, because a message may already show it. */
	function remove(item: DraftImage, sent: boolean) {
		drop([item]);
		if (item.status === "uploading") item.abort.abort();
		if (item.status === "ready" && !sent && item.reused !== true) {
			void api.deleteImage(deliveryId, item.image.id);
		}
	}

	return {
		draft,
		problem,
		add,
		retry,
		cite,
		remove,
		/** Takes the files of a sent message off the next one. */
		clearSent: (sent: readonly DraftImage[]) => {
			drop(sent);
			setProblem(null);
		},
		markReused: (images: readonly ImageId[]) =>
			replace(
				latest.current.map((item) =>
					item.status === "ready" && images.includes(item.image.id)
						? { ...item, reused: true }
						: item,
				),
			),
		saved: (): DraftDetails["files"] =>
			latest.current.map((item) =>
				item.status === "ready"
					? { image: item.image, reused: item.reused }
					: { name: item.name, mediaType: item.mediaType, bytes: item.bytes },
			),
	};
}
