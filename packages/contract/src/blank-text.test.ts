import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "./ids.ts";
import { OrgName } from "./orgs.ts";
import {
	CreateDeliveryRequest,
	CreateImageUploadRequest,
	CreateMachineRequest,
	DisplayName,
	PostMessageRequest,
} from "./web-api.ts";

const nul = "a\u0000b";

const codes = (value: string) =>
	[...value].map((char) => char.codePointAt(0)?.toString(16)).join(" ");

const invisibleOnly = [
	"\u200B",
	"\u200C",
	"\u200D",
	"\u2060",
	"\uFEFF",
	"\uFE0F",
	" \t\n\u00A0",
	"\u00A0\u200B\u200C\u200D\u2060\uFEFF\uFE0F",
];

test("a message or delivery title made only of invisible characters is refused", () => {
	for (const body of invisibleOnly) {
		assert.equal(
			PostMessageRequest.safeParse({ body }).success,
			false,
			codes(body),
		);
		assert.equal(
			CreateDeliveryRequest.safeParse({ title: body }).success,
			false,
			codes(body),
		);
	}
});

test("a NUL in user text is invalid", () => {
	assert.equal(CreateDeliveryRequest.safeParse({ title: nul }).success, false);
	assert.equal(
		CreateDeliveryRequest.safeParse({ title: "ok", brief: nul }).success,
		false,
	);
	assert.equal(CreateDeliveryRequest.safeParse({ title: "ok" }).success, true);
	assert.equal(DisplayName.safeParse(nul).success, false);
	assert.equal(OrgName.safeParse(nul).success, false);
	assert.equal(CreateMachineRequest.safeParse({ name: nul }).success, false);
	assert.equal(
		CreateImageUploadRequest.safeParse({
			name: nul,
			mediaType: "image/png",
			bytes: 8,
		}).success,
		false,
	);
	assert.equal(DisplayName.safeParse("Ada").success, true);
});

test("visible text keeps joiners and variation selectors, and blank padding is dropped", () => {
	const family = "👨\u200D👩\u200D👧";
	const heart = "❤\uFE0F";
	assert.equal(PostMessageRequest.parse({ body: family }).body, family);
	assert.equal(PostMessageRequest.parse({ body: heart }).body, heart);
	assert.equal(
		PostMessageRequest.parse({ body: "hello\u200Bworld" }).body,
		"hello\u200Bworld",
	);
	assert.equal(PostMessageRequest.parse({ body: "  你好  " }).body, "你好");
	const withImage = PostMessageRequest.parse({
		body: " \u200B\u200D ",
		images: [newId.image()],
	});
	assert.equal(withImage.body, "");
	assert.equal(withImage.images?.length, 1);
	assert.equal(
		CreateDeliveryRequest.parse({ title: "  发布\u200B方案  " }).title,
		"发布\u200B方案",
	);
	assert.equal(CreateDeliveryRequest.parse({ title: family }).title, family);
});
