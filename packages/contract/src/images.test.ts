import assert from "node:assert/strict";
import { test } from "node:test";
import {
	AntigravityModel,
	ClaudeModel,
	CodexModel,
	CursorModel,
	Message,
} from "./events.ts";
import { newId } from "./ids.ts";
import {
	AttachmentMediaType,
	attachmentAcceptAttribute,
	attachmentLimits,
	cleanImageName,
	imageNameFromHeader,
	imageSentences,
	imagesOf,
	isImageMediaType,
	MessageImage,
	machineAttachmentBlock,
	maxBytesForMediaType,
	modalitiesFor,
	modalityOf,
	multimodalSince,
	normalizeAttachmentMediaType,
	requiresMultimodalContract,
	seesImages,
	supportsModality,
	unsupportedModalityFor,
} from "./images.ts";
import { version } from "./version.ts";
import { CreateImageUploadRequest, PostMessageRequest } from "./web-api.ts";

const image = () =>
	MessageImage.parse({
		id: newId.image(),
		name: "顶栏.png",
		mediaType: "image/png",
		bytes: 32,
	});

test("only composer-2.5 cannot see images", () => {
	const models = [
		...ClaudeModel.options,
		...CodexModel.options,
		...CursorModel.options,
		...AntigravityModel.options,
	];
	assert.equal(seesImages("composer-2.5"), false);
	for (const model of models) {
		assert.equal(seesImages(model), model !== "composer-2.5", model);
	}
});

test("modalitiesFor encodes the verified runner x model capability matrix", () => {
	for (const model of ClaudeModel.options) {
		assert.deepEqual(modalitiesFor("claude-code", model), [
			"image",
			"pdf",
			"text",
		]);
		assert.equal(supportsModality("claude-code", model, "pdf"), true);
		assert.equal(supportsModality("claude-code", model, "audio"), false);
		assert.equal(supportsModality("claude-code", model, "video"), false);
	}
	for (const model of CodexModel.options) {
		assert.deepEqual(modalitiesFor("codex", model), ["image"]);
	}
	for (const model of CursorModel.options) {
		assert.deepEqual(
			modalitiesFor("cursor", model),
			model === "composer-2.5" ? [] : ["image", "pdf", "text"],
		);
	}
	for (const model of AntigravityModel.options) {
		assert.deepEqual(
			modalitiesFor("antigravity", model),
			model.startsWith("gemini-")
				? ["image", "pdf", "audio", "video", "text"]
				: ["image", "pdf", "video", "text"],
		);
	}

	assert.equal(
		unsupportedModalityFor("antigravity", "claude-opus-5-5", [
			"image/png",
			"video/mp4",
			"audio/wav",
		]),
		"audio",
	);
	assert.equal(
		unsupportedModalityFor("antigravity", "gemini-4-hydrogen", [
			"image/png",
			"application/pdf",
			"audio/wav",
			"video/mp4",
			"text/markdown",
		]),
		undefined,
	);
	assert.equal(
		unsupportedModalityFor("codex", "gpt-6.2-sol", [
			"image/png",
			"application/pdf",
		]),
		"pdf",
	);
});

test("requiresMultimodalContract gates Antigravity and non-image modalities", () => {
	assert.equal(requiresMultimodalContract("antigravity", []), false);
	assert.equal(requiresMultimodalContract("antigravity", ["image/png"]), true);
	assert.equal(requiresMultimodalContract("claude-code", ["image/png"]), false);
	assert.equal(
		requiresMultimodalContract("claude-code", ["image/png", "application/pdf"]),
		true,
	);
	assert.equal(requiresMultimodalContract("cursor", ["text/plain"]), true);
	assert.equal(requiresMultimodalContract("codex", ["image/webp"]), false);
	assert.equal(multimodalSince, "2.2.0");
	assert.equal(
		machineAttachmentBlock(
			version("2.1.0"),
			"antigravity",
			["image/png"],
			"笔记本",
		),
		imageSentences.machineMultimodal("笔记本"),
	);
	assert.equal(
		machineAttachmentBlock(
			version("2.2.0"),
			"antigravity",
			["image/png"],
			"笔记本",
		),
		undefined,
	);
	assert.equal(
		machineAttachmentBlock(
			version("2.1.0"),
			"claude-code",
			["application/pdf"],
			"笔记本",
		),
		imageSentences.machineMultimodal("笔记本"),
	);
	assert.equal(
		machineAttachmentBlock(
			version("2.1.0"),
			"claude-code",
			["image/png"],
			"笔记本",
		),
		undefined,
	);
});

test("modalityOf, isImageMediaType, and size limits cover all 19 MIME types", () => {
	assert.equal(AttachmentMediaType.options.length, 19);
	assert.equal(modalityOf("image/jpeg"), "image");
	assert.equal(modalityOf("application/pdf"), "pdf");
	assert.equal(modalityOf("audio/wav"), "audio");
	assert.equal(modalityOf("audio/webm"), "audio");
	assert.equal(modalityOf("video/quicktime"), "video");
	assert.equal(modalityOf("text/markdown"), "text");
	assert.equal(modalityOf("application/json"), "text");

	assert.equal(isImageMediaType("image/png"), true);
	assert.equal(isImageMediaType("application/pdf"), false);

	assert.equal(
		maxBytesForMediaType("image/png"),
		attachmentLimits.maxBytesByModality.image,
	);
	assert.equal(
		maxBytesForMediaType("application/pdf"),
		attachmentLimits.maxBytesByModality.pdf,
	);
	assert.equal(
		maxBytesForMediaType("audio/mpeg"),
		attachmentLimits.maxBytesByModality.audio,
	);
	assert.equal(
		maxBytesForMediaType("video/mp4"),
		attachmentLimits.maxBytesByModality.video,
	);
	assert.equal(
		maxBytesForMediaType("text/plain"),
		attachmentLimits.maxBytesByModality.text,
	);

	assert.equal(
		imageSentences.size("doc.pdf", 20 * 1024 * 1024),
		"「doc.pdf」超过 20 MB，没有添加。",
	);
	assert.equal(
		imageSentences.size("note.md", 2 * 1024 * 1024),
		"「note.md」超过 2 MB，没有添加。",
	);
	assert.ok(attachmentAcceptAttribute.includes("application/pdf"));
	assert.ok(attachmentAcceptAttribute.includes(".md"));
});

test("normalizeAttachmentMediaType handles aliases, parameters, and extension fallbacks", () => {
	assert.equal(normalizeAttachmentMediaType("image/jpg"), "image/jpeg");
	assert.equal(
		normalizeAttachmentMediaType("IMAGE/PNG; charset=utf-8"),
		"image/png",
	);
	assert.equal(normalizeAttachmentMediaType("audio/mp3"), "audio/mpeg");
	assert.equal(normalizeAttachmentMediaType("audio/x-wav"), "audio/wav");
	assert.equal(normalizeAttachmentMediaType("audio/wave"), "audio/wav");
	assert.equal(normalizeAttachmentMediaType("audio/x-m4a"), "audio/mp4");
	assert.equal(normalizeAttachmentMediaType("audio/m4a"), "audio/mp4");
	assert.equal(
		normalizeAttachmentMediaType("text/x-markdown"),
		"text/markdown",
	);

	assert.equal(normalizeAttachmentMediaType("", "notes.md"), "text/markdown");
	assert.equal(
		normalizeAttachmentMediaType("application/octet-stream", "clip.MOV"),
		"video/quicktime",
	);
	assert.equal(
		normalizeAttachmentMediaType(undefined, "voice.weba"),
		"audio/webm",
	);
	assert.equal(
		normalizeAttachmentMediaType("text/html", "notes.txt"),
		undefined,
	);
	assert.equal(normalizeAttachmentMediaType("", "archive.zip"), undefined);
	assert.equal(normalizeAttachmentMediaType("", "noext"), undefined);
});

test("MessageImage and CreateImageUploadRequest enforce per-modality size limits", () => {
	assert.equal(
		MessageImage.safeParse({
			id: newId.image(),
			name: "paper.pdf",
			mediaType: "application/pdf",
			bytes: 15 * 1024 * 1024,
		}).success,
		true,
	);
	assert.equal(
		MessageImage.safeParse({
			id: newId.image(),
			name: "big.png",
			mediaType: "image/png",
			bytes: 11 * 1024 * 1024,
		}).success,
		false,
	);
	assert.equal(
		MessageImage.safeParse({
			id: newId.image(),
			name: "huge.txt",
			mediaType: "text/plain",
			bytes: 3 * 1024 * 1024,
		}).success,
		false,
	);
	assert.equal(
		CreateImageUploadRequest.safeParse({
			name: "notes.md",
			mediaType: "text/markdown",
			bytes: 2 * 1024 * 1024,
		}).success,
		true,
	);
	assert.equal(
		CreateImageUploadRequest.safeParse({
			name: "notes.md",
			mediaType: "text/markdown",
			bytes: 2 * 1024 * 1024 + 1,
		}).success,
		false,
	);
});

test("an old message without images still parses", () => {
	const message = Message.parse({
		id: newId.message(),
		authorId: newId.member(),
		body: "hello",
		mentions: [],
	});
	assert.deepEqual(imagesOf(message), []);
});

test("an image-only message parses, and a message with neither text nor images does not", () => {
	const attached = image();
	const message = Message.parse({
		id: newId.message(),
		authorId: newId.member(),
		body: "",
		mentions: [],
		images: [attached],
	});
	assert.deepEqual(imagesOf(message), [attached]);
	assert.equal(
		Message.safeParse({
			id: newId.message(),
			authorId: newId.member(),
			body: "",
			mentions: [],
		}).success,
		false,
	);
	assert.equal(
		PostMessageRequest.safeParse({ body: "  ", images: [attached.id] }).success,
		true,
	);
	assert.equal(PostMessageRequest.safeParse({ body: "   " }).success, false);
});

test("an image name drops line breaks and path separators", () => {
	assert.equal(cleanImageName("  ../a\\b\n.png  "), "..ab.png");
	assert.equal(cleanImageName("   "), "图片");
	assert.equal(imageNameFromHeader(undefined), "图片");
	assert.equal(imageNameFromHeader(encodeURIComponent("顶栏.png")), "顶栏.png");
	assert.equal(imageNameFromHeader("100%"), "100%");
	assert.equal(imageNameFromHeader("%"), "%");
});
