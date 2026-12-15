import assert from "node:assert/strict";
import { test } from "node:test";
import type { Hono } from "hono";
import { ApiError } from "../../../../packages/contract/src/errors.ts";
import type { DeliveryId } from "../../../../packages/contract/src/ids.ts";
import {
	attachmentLimits,
	imageLimits,
	imageNameHeader,
	imageSentences,
	type MessageImage,
} from "../../../../packages/contract/src/images.ts";
import {
	contractHeader,
	contractVersion,
	version,
} from "../../../../packages/contract/src/version.ts";
import {
	AgentReadinessList,
	CreatedImageUpload,
	paths,
	UploadedImage,
} from "../../../../packages/contract/src/web-api.ts";
import {
	addAgent,
	type Client,
	createDelivery,
	createMachine,
	eventually,
	inviteToJoin,
	json,
	openReadyMachine,
	readEvents,
	say,
	setUpAdmin,
	startPupa,
} from "../../testing.ts";
import { magicMatches } from "./images.ts";

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

const upload = (
	app: Hono,
	client: Client,
	deliveryId: DeliveryId,
	body: Uint8Array,
	headers: Record<string, string> = {},
) =>
	app.request(paths.uploadImage(deliveryId), {
		method: "POST",
		headers: {
			cookie: client.cookie ?? "",
			[contractHeader]: contractVersion.web,
			"content-type": "image/png",
			[imageNameHeader]: encodeURIComponent("点.png"),
			...headers,
		},
		body,
	});

const messageOf = async (response: Response) =>
	ApiError.parse(await json(response)).error.message;

test("upload stores a real image and rejects the wrong bytes, type, and size", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const { app } = pupa;

	const wrongMagic = await upload(
		app,
		ana.client,
		delivery.id,
		Buffer.from([0xff, 0xd8, 0xff]),
	);
	assert.equal(wrongMagic.status, 400);
	assert.equal(await messageOf(wrongMagic), imageSentences.type("点.png"));

	const wrongType = await upload(app, ana.client, delivery.id, png, {
		"content-type": "text/plain",
	});
	assert.equal(wrongType.status, 400);
	assert.equal(await messageOf(wrongType), imageSentences.type("点.png"));

	const tooBig = await upload(
		app,
		ana.client,
		delivery.id,
		Buffer.concat([png, Buffer.alloc(imageLimits.maxBytes)]),
	);
	assert.equal(tooBig.status, 413);
	assert.equal(await messageOf(tooBig), imageSentences.size("点.png"));

	const pastTheCap = await upload(
		app,
		ana.client,
		delivery.id,
		Buffer.alloc(imageLimits.maxBytes + 8 * 1024 + 1),
	);
	assert.equal(pastTheCap.status, 413);
	assert.equal(await messageOf(pastTheCap), imageSentences.size("点.png"));

	const stored = await upload(app, ana.client, delivery.id, png, {
		[imageNameHeader]: encodeURIComponent("顶栏.png"),
	});
	assert.equal(stored.status, 201);
	const { image } = UploadedImage.parse(await json(stored));
	assert.equal(image.name, "顶栏.png");
	assert.equal(image.bytes, png.byteLength);
	assert.equal(JSON.stringify(image).includes(png.toString("base64")), false);

	const posted = await ana.client.post(paths.messages(delivery.id), {
		body: "看这张",
		images: [image.id],
	});
	assert.equal(posted.status, 201);
	const events = await readEvents(ana.client, delivery.id, (seen) =>
		seen.some(
			(event) =>
				event.kind === "message.posted" && event.message.body === "看这张",
		),
	);
	const message = events.find(
		(event) =>
			event.kind === "message.posted" && event.message.body === "看这张",
	);
	assert.equal(message?.kind, "message.posted");
	if (message?.kind !== "message.posted") return;
	assert.deepEqual(message.message.images, [image]);
	assert.equal(
		JSON.stringify(message.message).includes(png.toString("base64")),
		false,
	);
	const fetched = await ana.client.get(paths.image(delivery.id, image.id));
	assert.equal(fetched.status, 200);
	assert.equal(fetched.headers.get("content-type"), "image/png");
	assert.equal(fetched.headers.get("x-content-type-options"), "nosniff");
	assert.equal(fetched.headers.get("cache-control"), "private");
	assert.match(fetched.headers.get("content-disposition") ?? "", /inline;/);
	assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), png);

	const again = await ana.client.post(paths.messages(delivery.id), {
		body: "再看一次",
		images: [image.id],
	});
	assert.equal(again.status, 409);
	const after = await readEvents(ana.client, delivery.id, (seen) =>
		seen.some(
			(event) =>
				event.kind === "message.posted" && event.message.body === "看这张",
		),
	);
	assert.equal(
		after.filter(
			(event) =>
				event.kind === "message.posted" &&
				event.message.images?.some((item) => item.id === image.id),
		).length,
		1,
	);
});

test("a non-member and an unbound id cannot read an image, and delete follows the binding", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const other = await createDelivery(ana.client, { title: "别的交付" });
	const bo = await inviteToJoin(pupa.app, ana.client, other.id, {
		email: "bo@example.com",
		displayName: "Bo",
	});
	const loose = UploadedImage.parse(
		await json(await upload(pupa.app, ana.client, delivery.id, png)),
	);
	assert.equal(
		(await ana.client.get(paths.image(delivery.id, loose.image.id))).status,
		404,
	);
	assert.equal(
		(await ana.client.delete(paths.deleteImage(delivery.id, loose.image.id)))
			.status,
		204,
	);
	const kept = UploadedImage.parse(
		await json(await upload(pupa.app, ana.client, delivery.id, png)),
	);
	assert.equal(
		(
			await ana.client.post(paths.messages(delivery.id), {
				body: "",
				images: [kept.image.id],
			})
		).status,
		201,
	);
	assert.equal(
		(await bo.client.get(paths.image(delivery.id, kept.image.id))).status,
		404,
	);
	const removed = await ana.client.delete(
		paths.deleteImage(delivery.id, kept.image.id),
	);
	assert.equal(removed.status, 409);
	const events = await readEvents(ana.client, delivery.id, (seen) =>
		seen.some(
			(event) => event.kind === "message.posted" && event.message.body === "",
		),
	);
	const posted = events.find(
		(event) => event.kind === "message.posted" && event.message.body === "",
	);
	assert.equal(posted?.kind, "message.posted");
	if (posted?.kind !== "message.posted") return;
	assert.equal(
		events.some((event) => event.kind === "run.queued"),
		false,
	);
	const image: MessageImage = kept.image;
	assert.equal(posted.message.images?.[0]?.id, image.id);
});

test("images are refused for an old machine, a model without vision, and a machine that just disconnected", async (t) => {
	const pupa = await startPupa({
		limits: { disconnectGraceMs: 400 },
		contract: {
			machine: { current: version(contractVersion.machine), oldestMajor: 1 },
		},
	});
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const image = UploadedImage.parse(
		await json(await upload(pupa.app, ana.client, delivery.id, png)),
	).image;
	const refused = async (body: string) => {
		const response = await ana.client.post(paths.messages(delivery.id), {
			body,
			images: [image.id],
		});
		assert.equal(response.status, 409);
		const error = ApiError.parse(await json(response)).error;
		assert.equal(error.code, "program_not_ready");
		return error.message;
	};
	const absent = async (body: string) => {
		const events = await readEvents(ana.client, delivery.id, (seen) =>
			seen.some((event) => event.kind === "member.joined"),
		);
		assert.equal(
			events.some(
				(event) =>
					event.kind === "message.posted" && event.message.body === body,
			),
			false,
		);
	};

	const old = await createMachine(ana.client, "旧电脑");
	const closeOld = await openReadyMachine(pupa.app, old.token, {
		contract: "1.5.0",
	});
	t.after(closeOld);
	await addAgent(
		ana.client,
		delivery.id,
		"old",
		{
			kind: "machine",
			machineId: old.machine.id,
			acceptsRoomCommands: true,
		},
		{ displayName: "旧程序" },
	);
	assert.equal(await refused("@old 看图"), imageSentences.machine("旧电脑"));
	await absent("@old 看图");
	await say(ana.client, delivery.id, "@old 只写字");

	const vision = await createMachine(ana.client, "新电脑");
	const closeVision = await openReadyMachine(pupa.app, vision.token);
	await addAgent(
		ana.client,
		delivery.id,
		"composer",
		{
			kind: "machine",
			machineId: vision.machine.id,
			acceptsRoomCommands: true,
		},
		{ runner: "cursor", model: "composer-2.5", displayName: "Composer" },
	);
	assert.equal(
		await refused("@composer 看图"),
		imageSentences.model("Composer"),
	);
	await absent("@composer 看图");
	await addAgent(
		ana.client,
		delivery.id,
		"agy",
		{
			kind: "machine",
			machineId: vision.machine.id,
			acceptsRoomCommands: true,
		},
		{
			runner: "antigravity",
			model: "claude-sonnet-5-5",
			displayName: "Antigravity",
		},
	);
	const wav = Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ");
	const uploadedWav = UploadedImage.parse(
		await json(
			await upload(pupa.app, ana.client, delivery.id, wav, {
				"content-type": "audio/wav",
				[imageNameHeader]: encodeURIComponent("voice.wav"),
			}),
		),
	).image;
	const refusedAudio = await ana.client.post(paths.messages(delivery.id), {
		body: "@agy 听这段",
		images: [uploadedWav.id],
	});
	assert.equal(refusedAudio.status, 409);
	assert.equal(
		ApiError.parse(await json(refusedAudio)).error.message,
		imageSentences.modality("Antigravity", "audio"),
	);
	await absent("@agy 听这段");
	await say(ana.client, delivery.id, "@composer 只写字");

	await closeVision();
	const duringGrace = await ana.client.post(paths.messages(delivery.id), {
		body: "@composer 等等",
	});
	assert.equal(duringGrace.status, 201);
	assert.equal(
		await refused("@composer 带图"),
		"「新电脑」还没连上。请先在那台电脑上启动机器程序，连上后再试。",
	);
	await absent("@composer 带图");
	await eventually(async () => {
		const readiness = AgentReadinessList.parse(
			await json(await ana.client.get(paths.agentReadiness(delivery.id))),
		);
		return readiness.blocked.some(
			(entry) => entry.state === "offline" && entry.machineName === "新电脑",
		);
	}, "the grace period ends");
	assert.equal(
		await refused("@composer 离线了"),
		"「新电脑」还没连上。请先在那台电脑上启动机器程序，连上后再试。",
	);
	await absent("@composer 离线了");
});

test("multimodal uploads validate magic bytes, per-modality size caps, and sandbox headers", async (t) => {
	// Direct magicMatches coverage across all 5 modalities
	assert.equal(
		magicMatches("application/pdf", Buffer.from("%PDF-1.7\n")),
		true,
	);
	assert.equal(magicMatches("application/pdf", Buffer.from("NOTPDF")), false);
	assert.equal(
		magicMatches("audio/wav", Buffer.from("RIFF\x10\x00\x00\x00WAVE")),
		true,
	);
	assert.equal(magicMatches("audio/mpeg", Buffer.from("ID3\x04\x00")), true);
	assert.equal(
		magicMatches("audio/mpeg", Buffer.from([0xff, 0xfb, 0x90])),
		true,
	);
	assert.equal(magicMatches("audio/ogg", Buffer.from("OggS\x00")), true);
	assert.equal(
		magicMatches(
			"audio/mp4",
			Buffer.from([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70]),
		),
		true,
	);
	assert.equal(magicMatches("audio/flac", Buffer.from("fLaC\x00")), true);
	assert.equal(
		magicMatches("audio/aac", Buffer.from([0xff, 0xf1, 0x50])),
		true,
	);
	assert.equal(magicMatches("audio/aac", Buffer.from("ADIF")), true);
	assert.equal(
		magicMatches("audio/webm", Buffer.from([0x1a, 0x45, 0xdf, 0xa3])),
		true,
	);
	assert.equal(
		magicMatches("video/webm", Buffer.from([0x1a, 0x45, 0xdf, 0xa3])),
		true,
	);
	assert.equal(
		magicMatches(
			"video/mp4",
			Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]),
		),
		true,
	);
	assert.equal(
		magicMatches(
			"video/quicktime",
			Buffer.from([0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76]),
		),
		true,
	);
	// Truncated UTF-8 prefix tolerance (3-byte CJK character split across slice boundary)
	const cjk = Buffer.from("你好世界".repeat(100), "utf8");
	const splitPrefix = cjk.subarray(0, 512);
	assert.equal(
		magicMatches("text/markdown", splitPrefix, { prefix: true }),
		true,
	);
	assert.equal(magicMatches("text/plain", Buffer.from("abc\0def")), false);
	assert.equal(magicMatches("text/plain", new Uint8Array(0)), false);

	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const { app } = pupa;

	// Text file over 2 MB rejected with 2 MB message
	const tooBigText = await upload(
		app,
		ana.client,
		delivery.id,
		Buffer.alloc(attachmentLimits.maxBytesByModality.text + 1, "a"),
		{
			"content-type": "text/plain",
			[imageNameHeader]: encodeURIComponent("big.txt"),
		},
	);
	assert.equal(tooBigText.status, 413);
	assert.equal(
		await messageOf(tooBigText),
		imageSentences.size("big.txt", attachmentLimits.maxBytesByModality.text),
	);

	// Direct claim-check upload of a UTF-8 Markdown file > 512 bytes (tests 512B prefix inspection)
	const created = CreatedImageUpload.parse(
		await json(
			await ana.client.post(paths.createImageUpload(delivery.id), {
				name: "说明.md",
				mediaType: "text/markdown",
				bytes: cjk.byteLength,
			}),
		),
	);
	const put = await app.request(created.upload.url, {
		method: created.upload.method,
		headers: created.upload.headers,
		body: cjk,
	});
	assert.equal(put.status, 200);
	const completed = UploadedImage.parse(
		await json(
			await ana.client.post(
				paths.completeImageUpload(delivery.id, created.image.id),
			),
		),
	);
	assert.equal(completed.image.mediaType, "text/markdown");

	// Bind and download: non-image responses carry Content-Security-Policy: sandbox
	const posted = await ana.client.post(paths.messages(delivery.id), {
		body: "看文档",
		images: [completed.image.id],
	});
	assert.equal(posted.status, 201);
	const fetched = await ana.client.get(
		paths.image(delivery.id, completed.image.id),
	);
	assert.equal(fetched.status, 200);
	assert.equal(fetched.headers.get("content-type"), "text/markdown");
	assert.equal(fetched.headers.get("content-security-policy"), "sandbox");
});
