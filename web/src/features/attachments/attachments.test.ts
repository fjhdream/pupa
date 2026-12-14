import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@pupa/contract/ids.ts";
import { MessageImage } from "@pupa/contract/images.ts";
import { modalityBadge, partitionAttachments } from "./attachments.ts";

test("partitionAttachments separates images from non-image files in original order", () => {
	const items = [
		MessageImage.parse({
			id: newId.image(),
			name: "shot.png",
			mediaType: "image/png",
			bytes: 120,
		}),
		MessageImage.parse({
			id: newId.image(),
			name: "spec.pdf",
			mediaType: "application/pdf",
			bytes: 2048,
		}),
		MessageImage.parse({
			id: newId.image(),
			name: "voice.wav",
			mediaType: "audio/wav",
			bytes: 4096,
		}),
		MessageImage.parse({
			id: newId.image(),
			name: "demo.mp4",
			mediaType: "video/mp4",
			bytes: 8192,
		}),
		MessageImage.parse({
			id: newId.image(),
			name: "notes.md",
			mediaType: "text/markdown",
			bytes: 64,
		}),
		MessageImage.parse({
			id: newId.image(),
			name: "photo.webp",
			mediaType: "image/webp",
			bytes: 240,
		}),
	];

	const { photos, files } = partitionAttachments(items);
	assert.deepEqual(
		photos.map((item) => item.name),
		["shot.png", "photo.webp"],
	);
	assert.deepEqual(
		files.map((item) => item.name),
		["spec.pdf", "voice.wav", "demo.mp4", "notes.md"],
	);
	assert.equal(modalityBadge("image/png"), "图片");
	assert.equal(modalityBadge("application/pdf"), "PDF");
	assert.equal(modalityBadge("audio/wav"), "音频");
	assert.equal(modalityBadge("video/mp4"), "视频");
	assert.equal(modalityBadge("text/markdown"), "文本");
});
