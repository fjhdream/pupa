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
	cleanImageName,
	imageNameFromHeader,
	imagesOf,
	MessageImage,
	seesImages,
} from "./images.ts";
import { PostMessageRequest } from "./web-api.ts";

const image = () =>
	MessageImage.parse({
		id: newId.image(),
		name: "顶栏.png",
		mediaType: "image/png",
		bytes: 32,
	});

test("composer and Antigravity's Gemini models cannot see images", () => {
	const models = [
		...ClaudeModel.options,
		...CodexModel.options,
		...CursorModel.options,
	];
	assert.equal(seesImages("composer-2.5"), false);
	for (const model of models) {
		assert.equal(seesImages(model), model !== "composer-2.5", model);
	}
	for (const model of AntigravityModel.options) {
		assert.equal(seesImages(model), !model.startsWith("gemini-"), model);
	}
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
