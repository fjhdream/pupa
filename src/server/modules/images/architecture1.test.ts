import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Hono } from "hono";
import {
	chatAssetStagePath,
	chatAssetWorkspacePath,
	inlineTextThresholdBytes,
} from "../../../../packages/contract/src/delivery-plan.ts";
import { ApiError } from "../../../../packages/contract/src/errors.ts";
import type { DeliveryId } from "../../../../packages/contract/src/ids.ts";
import {
	imageNameHeader,
	imageSentences,
} from "../../../../packages/contract/src/images.ts";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import {
	contractHeader,
	contractVersion,
} from "../../../../packages/contract/src/version.ts";
import {
	MachineList,
	paths,
	UploadedArtifact,
	UploadedImage,
} from "../../../../packages/contract/src/web-api.ts";
import { artifactNameHeader } from "../../../../packages/contract/src/workspaces.ts";
import { runMachine } from "../../../machine/run-machine.ts";
import type { AgentRunner, RunRequest } from "../../../runtime/runner.ts";
import { openPostgresStore } from "../../store-postgres.ts";
import {
	addAgent,
	type Client,
	createDelivery,
	createMachine,
	eventually,
	json,
	listen,
	openReadyMachine,
	quietLog,
	readEvents,
	setUpAdmin,
	startPupa,
	tempDir,
} from "../../testing.ts";
import { sha256OfBytes } from "./images.ts";

const upload = async (
	app: Hono,
	client: Client,
	deliveryId: DeliveryId,
	name: string,
	mediaType: string,
	body: Uint8Array,
) => {
	const res = await app.request(paths.uploadImage(deliveryId), {
		method: "POST",
		headers: {
			cookie: client.cookie ?? "",
			[contractHeader]: contractVersion.web,
			"content-type": mediaType,
			[imageNameHeader]: encodeURIComponent(name),
		},
		body,
	});
	assert.equal(res.status, 201, `upload ${name} answered ${res.status}`);
	return UploadedImage.parse(await json(res)).image;
};

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

test("content-addressed dedup, zero-copy promote (3.A), and re-citation (1.A)", async (t) => {
	const dataDir = tempDir();
	const pupa = await startPupa({ dataDir });
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);

	const pdfBytes = Buffer.from("%PDF-1.7\nArchitecture 1 content-addressed");
	const sha = sha256OfBytes(pdfBytes);

	// Upload identical bytes three times: commit first two, delete third unbound draft
	const img1 = await upload(
		pupa.app,
		ana.client,
		delivery.id,
		"spec.pdf",
		"application/pdf",
		pdfBytes,
	);
	const img2 = await upload(
		pupa.app,
		ana.client,
		delivery.id,
		"spec-copy.pdf",
		"application/pdf",
		pdfBytes,
	);
	const unboundDraft = await upload(
		pupa.app,
		ana.client,
		delivery.id,
		"draft.pdf",
		"application/pdf",
		pdfBytes,
	);
	assert.equal("sha256" in img1, false);

	// Unbound draft cannot be promoted (404) or re-cited (404)
	assert.equal(
		(
			await ana.client.post(
				paths.promoteImage(delivery.id, unboundDraft.id),
				{},
			)
		).status,
		404,
	);
	assert.equal(
		(
			await ana.client.post(paths.messages(delivery.id), {
				body: "try unbound reuse",
				reusedImages: [unboundDraft.id],
			})
		).status,
		404,
	);

	// Commit img1 and img2 -> both converge on one content-addressed blob
	assert.equal(
		(
			await ana.client.post(paths.messages(delivery.id), {
				body: "first",
				images: [img1.id],
			})
		).status,
		201,
	);
	assert.equal(
		(
			await ana.client.post(paths.messages(delivery.id), {
				body: "second",
				images: [img2.id],
			})
		).status,
		201,
	);
	const canonicalFile = join(dataDir, "objects", "assets", delivery.id, sha);
	assert.equal(existsSync(canonicalFile), true);

	// Deleting unbound draft with same content MUST NOT delete committed blob
	assert.equal(
		(await ana.client.delete(paths.deleteImage(delivery.id, unboundDraft.id)))
			.status,
		204,
	);
	assert.equal(existsSync(canonicalFile), true);
	const dl1 = await ana.client.get(paths.image(delivery.id, img1.id));
	assert.equal(dl1.status, 200);
	assert.deepEqual(Buffer.from(await dl1.arrayBuffer()), pdfBytes);

	// A pre-upgrade publication has the same file metadata but no source image ID.
	const legacy = await pupa.app.request(paths.uploadArtifact(delivery.id), {
		method: "POST",
		headers: {
			cookie: ana.client.cookie ?? "",
			[contractHeader]: contractVersion.web,
			"content-type": "application/pdf",
			[artifactNameHeader]: "spec-copy.pdf",
		},
		body: pdfBytes,
	});
	const existing = UploadedArtifact.parse(await json(legacy)).artifact;
	assert.equal(existing.sourceImageId, undefined);
	const match = await ana.client.post(
		paths.promoteImage(delivery.id, img2.id),
		{ expectedLatestSourceId: null },
	);
	assert.equal(
		UploadedArtifact.parse(await json(match)).artifact.id,
		existing.id,
	);
	const publish = await ana.client.post(
		paths.promoteImage(delivery.id, img2.id),
		{ expectedLatestSourceId: existing.id },
	);
	const next = UploadedArtifact.parse(await json(publish)).artifact;
	assert.equal(next.sourceImageId, img2.id);
	assert.equal(next.version, 2);

	// Zero-copy promote (3.A): creates v1 and v2 pointing to assets/<deliveryId>/<sha>
	const p1 = await ana.client.post(paths.promoteImage(delivery.id, img1.id), {
		summary: "从讨论收录",
		expectedLatestSourceId: null,
	});
	assert.equal(p1.status, 201);
	const art1 = UploadedArtifact.parse(await json(p1)).artifact;
	assert.equal(art1.name, "spec.pdf");
	assert.equal(art1.version, 1);
	if (art1.source.kind !== "file") assert.fail("expected file artifact");
	assert.equal(art1.source.sha256, sha);
	assert.equal(art1.source.bytes, pdfBytes.byteLength);

	const artDl = await ana.client.get(
		paths.downloadArtifact(delivery.id, art1.id),
	);
	assert.equal(artDl.status, 200);
	assert.deepEqual(Buffer.from(await artDl.arrayBuffer()), pdfBytes);

	const p2 = await ana.client.post(
		paths.promoteImage(delivery.id, img1.id),
		{},
	);
	assert.equal(p2.status, 201);
	const art2 = UploadedArtifact.parse(await json(p2)).artifact;
	assert.equal(art2.version, 2);
	if (art2.source.kind !== "file") assert.fail("expected file artifact");
	assert.equal(art2.source.sha256, sha);

	// Re-citing img1 via reusedImages (1.A) works without re-upload; single-use images still returns 409
	assert.equal(
		(
			await ana.client.post(paths.messages(delivery.id), {
				body: "double bind",
				images: [img1.id],
			})
		).status,
		409,
	);
	const reusedPost = await ana.client.post(paths.messages(delivery.id), {
		body: "",
		reusedImages: [img1.id],
	});
	assert.equal(reusedPost.status, 201);
	const events = await readEvents(ana.client, delivery.id, (seen) =>
		seen.some(
			(event) =>
				event.kind === "message.posted" &&
				event.message.body === "" &&
				event.message.images?.some((item) => item.id === img1.id),
		),
	);
	assert.equal(
		events.filter(
			(event) =>
				event.kind === "message.posted" &&
				event.message.images?.some((item) => item.id === img1.id),
		).length,
		2,
	);
});

test("hard block on multi-@ unsupported modality (2.A) and per-runner PDF cap (4.A)", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const machine = await createMachine(ana.client, "Mac");
	const closeMachine = await openReadyMachine(pupa.app, machine.token);
	t.after(closeMachine);

	await addAgent(
		ana.client,
		delivery.id,
		"claude",
		{ kind: "server" },
		{
			displayName: "Claude",
		},
	);
	await addAgent(
		ana.client,
		delivery.id,
		"agy",
		{
			kind: "machine",
			machineId: machine.machine.id,
			acceptsRoomCommands: true,
		},
		{
			runner: "antigravity",
			model: "gemini-4-hydrogen",
			displayName: "Antigravity",
		},
	);

	// 2.A: multi-@ `@claude @agy` + MP3 hard blocks because Claude lacks audio
	const mp3 = await upload(
		pupa.app,
		ana.client,
		delivery.id,
		"clip.mp3",
		"audio/mpeg",
		Buffer.from("ID3\x04\x00\x00\x00\x00\x00\x00"),
	);
	const multiBlocked = await ana.client.post(paths.messages(delivery.id), {
		body: "@claude @agy 听这个",
		images: [mp3.id],
	});
	assert.equal(multiBlocked.status, 409);
	assert.equal(
		ApiError.parse(await json(multiBlocked)).error.message,
		imageSentences.modality("Claude", "audio"),
	);

	// 4.A: 12 MiB PDF blocked for Claude (10 MiB cap + 交付文件 hint), allowed for Antigravity (20 MiB cap)
	const pdf12 = Buffer.concat([
		Buffer.from("%PDF-1.7\n"),
		Buffer.alloc(12 * 1024 * 1024, "x"),
	]);
	const bigPdf = await upload(
		pupa.app,
		ana.client,
		delivery.id,
		"deck.pdf",
		"application/pdf",
		pdf12,
	);
	const blockedClaude = await ana.client.post(paths.messages(delivery.id), {
		body: "@claude 审一下",
		images: [bigPdf.id],
	});
	assert.equal(blockedClaude.status, 409);
	assert.equal(
		ApiError.parse(await json(blockedClaude)).error.message,
		imageSentences.overRunnerCap("Claude", "pdf", 10 * 1024 * 1024),
	);

	const allowedAgy = await ana.client.post(paths.messages(delivery.id), {
		body: "@agy 审一下",
		images: [bigPdf.id],
	});
	assert.equal(allowedAgy.status, 201);
});

test("server Claude stages >32KiB text and history into inbox/chat-assets while keeping small text inline", async (t) => {
	const seen: RunRequest[] = [];
	const runner: AgentRunner = async (request) => {
		seen.push(request);
		return { reply: "收到了" };
	};
	const pupa = await startPupa({ runner });
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	await addAgent(ana.client, delivery.id, "claude");

	// First message commits a historical PNG (no @mention)
	const histPng = await upload(
		pupa.app,
		ana.client,
		delivery.id,
		"old.png",
		"image/png",
		png,
	);
	assert.equal(
		(
			await ana.client.post(paths.messages(delivery.id), {
				body: "历史截图",
				images: [histPng.id],
			})
		).status,
		201,
	);

	// Trigger message attaches small text (<= 32 KiB) + large text (> 32 KiB)
	const smallBytes = Buffer.from("short note", "utf8");
	const largeBytes = Buffer.from(
		"L".repeat(inlineTextThresholdBytes + 100),
		"utf8",
	);
	const smallTxt = await upload(
		pupa.app,
		ana.client,
		delivery.id,
		"small.txt",
		"text/plain",
		smallBytes,
	);
	const largeTxt = await upload(
		pupa.app,
		ana.client,
		delivery.id,
		"large.md",
		"text/markdown",
		largeBytes,
	);
	assert.equal(
		(
			await ana.client.post(paths.messages(delivery.id), {
				body: "@claude 对比这两个文本",
				images: [smallTxt.id, largeTxt.id],
			})
		).status,
		201,
	);

	await readEvents(ana.client, delivery.id, (events) =>
		events.some((event) => event.kind === "run.finished"),
	);
	assert.equal(seen.length, 1);
	const req = seen[0];
	assert.ok(req);

	// Only smallTxt is passed inline; largeTxt and histPng are staged in inbox/chat-assets/
	assert.deepEqual(
		(req.images ?? []).map((item) => item.name),
		["small.txt"],
	);
	assert.deepEqual(
		readFileSync(join(req.workspace.inboxPath, chatAssetStagePath(largeTxt))),
		largeBytes,
	);
	assert.deepEqual(
		readFileSync(join(req.workspace.inboxPath, chatAssetStagePath(histPng))),
		png,
	);
	// Transcript contains staged workspace paths for staged assets and native marker for inline ones
	assert.ok(req.prompt.includes(chatAssetWorkspacePath(histPng)));
	assert.ok(req.prompt.includes(chatAssetWorkspacePath(largeTxt)));
	assert.equal(req.prompt.includes(chatAssetWorkspacePath(smallTxt)), false);
	assert.ok(
		req.prompt.includes(
			`[asset:${smallTxt.id} small.txt, text/plain, ${smallBytes.byteLength} bytes (attached natively)]`,
		),
	);
});

test("machine Grok receives PDF via native-link in inbox/chat-assets and history staged read-only", async (t) => {
	const pupa = await startPupa({
		runner: async () => {
			throw new Error("should not run on server");
		},
	});
	const server = await listen(pupa.app);
	const stopping = new AbortController();
	let running: Promise<void> | undefined;
	t.after(async () => {
		stopping.abort();
		await running?.catch(() => undefined);
		server.close();
		await pupa.close();
	});

	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const created = await createMachine(ana.client, "GrokMac");
	const seen: RunRequest[] = [];
	const cursorRunner: AgentRunner = async (request) => {
		seen.push(request);
		return { reply: "Grok 看到了" };
	};
	running = runMachine({
		serverUrl: server.url,
		token: created.token,
		workspacesRoot: tempDir(),
		runners: { "claude-code": cursorRunner, cursor: cursorRunner },
		log: quietLog,
		signal: stopping.signal,
		retryDelaysMs: [5, 5],
		probe: async () => readyReport(),
		childrenDir: tempDir(),
	});
	await eventually(async () => {
		const list = MachineList.parse(
			await json(await ana.client.get(paths.machines)),
		);
		return list.machines.some(
			(m) =>
				m.id === created.machine.id &&
				m.online &&
				m.programs.cursor.state === "ready",
		);
	}, "machine online with cursor ready");

	await addAgent(
		ana.client,
		delivery.id,
		"grok",
		{
			kind: "machine",
			machineId: created.machine.id,
			acceptsRoomCommands: true,
		},
		{ runner: "cursor", model: "grok-4.7", displayName: "Grok" },
	);

	// Historical image
	const hist = await upload(
		pupa.app,
		ana.client,
		delivery.id,
		"hist.png",
		"image/png",
		png,
	);
	assert.equal(
		(
			await ana.client.post(paths.messages(delivery.id), {
				body: "先发一张历史图",
				images: [hist.id],
			})
		).status,
		201,
	);

	// Trigger PDF for Grok -> must arrive as delivery: "native-link" inside inbox/chat-assets
	const pdfBytes = Buffer.from("%PDF-1.7\nGrok native link");
	const pdf = await upload(
		pupa.app,
		ana.client,
		delivery.id,
		"spec.pdf",
		"application/pdf",
		pdfBytes,
	);
	assert.equal(
		(
			await ana.client.post(paths.messages(delivery.id), {
				body: "@grok 读这个 PDF",
				images: [pdf.id],
			})
		).status,
		201,
	);

	await readEvents(ana.client, delivery.id, (events) =>
		events.some((event) => event.kind === "run.finished"),
	);
	assert.equal(seen.length, 1);
	const req = seen[0];
	assert.ok(req);
	assert.equal(req.images?.length, 1);
	const linked = req.images?.[0];
	assert.ok(linked);
	assert.equal(linked.delivery, "native-link");
	assert.equal(
		linked.path,
		join(req.workspace.inboxPath, chatAssetStagePath(pdf)),
	);
	assert.deepEqual(readFileSync(linked.path), pdfBytes);
	// Historical image staged in inbox/chat-assets and NOT in req.images
	assert.deepEqual(
		readFileSync(join(req.workspace.inboxPath, chatAssetStagePath(hist))),
		png,
	);
});

test("promoteImageToArtifact canonicalizes unpromoted committed/ claims before storing RoomArtifact", async (t) => {
	const dataDir = tempDir();
	const pupa = await startPupa({ dataDir });
	t.after(() => pupa.close());
	const store = await openPostgresStore(pupa.databaseUrl);
	t.after(() => store.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);

	const pdfBytes = Buffer.from("%PDF-1.7\nUnpromoted committed claim");
	const sha = sha256OfBytes(pdfBytes);
	const uploaded = await upload(
		pupa.app,
		ana.client,
		delivery.id,
		"legacy.pdf",
		"application/pdf",
		pdfBytes,
	);
	assert.equal(
		(
			await ana.client.post(paths.messages(delivery.id), {
				body: "commit legacy",
				images: [uploaded.id],
			})
		).status,
		201,
	);

	// Simulate an unpromoted committed/ claim (e.g. pre-upgrade or transient promote failure)
	const canonicalKey = pupa.objectStore.assetBlobKey(delivery.id, sha);
	const committedKey = pupa.objectStore.committedKey(delivery.id, uploaded.id);
	await pupa.objectStore.putObject(committedKey, pdfBytes, "application/pdf");
	await pupa.objectStore.deleteObject(canonicalKey);
	await store.updateImageClaimObjectKey(delivery.id, uploaded.id, committedKey);

	const promoted = await ana.client.post(
		paths.promoteImage(delivery.id, uploaded.id),
		{},
	);
	assert.equal(promoted.status, 201);
	const artifact = UploadedArtifact.parse(await json(promoted)).artifact;
	const row = await store.roomArtifact(delivery.id, artifact.id);
	const claim = await store.imageClaim(delivery.id, uploaded.id);
	assert.equal(row?.objectKey, canonicalKey);
	assert.equal(claim?.objectKey, canonicalKey);
	assert.equal(
		await pupa.objectStore.inspectObject(committedKey, 1),
		undefined,
	);

	const dl = await ana.client.get(
		paths.downloadArtifact(delivery.id, artifact.id),
	);
	assert.equal(dl.status, 200);
	assert.deepEqual(Buffer.from(await dl.arrayBuffer()), pdfBytes);
});

test("machine downloadImage falls back to authenticated jobImage endpoint and canonical blob if directUrl returns 404", async (t) => {
	const dataDir = tempDir();
	const pupa = await startPupa({
		dataDir,
		runner: async () => {
			throw new Error("should not run on server");
		},
	});
	const store = await openPostgresStore(pupa.databaseUrl);
	// Wrap pupa.app to inject a stale 404 directUrl on machine pull responses
	// (simulating an S3 presigned URL invalidated by concurrent canonicalization).
	const wrappedApp = new (pupa.app.constructor as typeof Hono)();
	wrappedApp.all("*", async (c) => {
		const res = await pupa.app.fetch(c.req.raw);
		if (c.req.path === "/api/machines/pull" && res.ok) {
			const payload = (await res.json()) as {
				jobs?: Array<{
					images?: Array<{ id: string }>;
					imageUrls?: Record<string, string>;
				}>;
			};
			for (const job of payload.jobs ?? []) {
				for (const img of job.images ?? []) {
					job.imageUrls ??= {};
					job.imageUrls[img.id] = "/object-transfer/stale-missing-key";
				}
			}
			return new Response(JSON.stringify(payload), {
				status: res.status,
				headers: { "content-type": "application/json" },
			});
		}
		return res;
	});
	const server = await listen(wrappedApp);
	const stopping = new AbortController();
	let running: Promise<void> | undefined;
	t.after(async () => {
		stopping.abort();
		await running?.catch(() => undefined);
		server.close();
		await store.close();
		await pupa.close();
	});

	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const created = await createMachine(ana.client, "FallbackMac");
	const seen: RunRequest[] = [];
	const cursorRunner: AgentRunner = async (request) => {
		seen.push(request);
		return { reply: "回退下载成功" };
	};
	running = runMachine({
		serverUrl: server.url,
		token: created.token,
		workspacesRoot: tempDir(),
		runners: { "claude-code": cursorRunner, cursor: cursorRunner },
		log: quietLog,
		signal: stopping.signal,
		retryDelaysMs: [5, 5],
		probe: async () => readyReport(),
		childrenDir: tempDir(),
	});
	await eventually(async () => {
		const list = MachineList.parse(
			await json(await ana.client.get(paths.machines)),
		);
		return list.machines.some(
			(m) =>
				m.id === created.machine.id &&
				m.online &&
				m.programs.cursor.state === "ready",
		);
	}, "machine online");

	await addAgent(
		ana.client,
		delivery.id,
		"grok",
		{
			kind: "machine",
			machineId: created.machine.id,
			acceptsRoomCommands: true,
		},
		{ runner: "cursor", model: "grok-4.7", displayName: "Grok" },
	);

	const pdfBytes = Buffer.from("%PDF-1.7\nFallback after canonicalization");
	const pdf = await upload(
		pupa.app,
		ana.client,
		delivery.id,
		"fallback.pdf",
		"application/pdf",
		pdfBytes,
	);
	assert.equal(
		(
			await ana.client.post(paths.messages(delivery.id), {
				body: "@grok 读这个 PDF",
				images: [pdf.id],
			})
		).status,
		201,
	);

	await readEvents(ana.client, delivery.id, (events) =>
		events.some((event) => event.kind === "run.finished"),
	);
	assert.equal(seen.length, 1);
	const linked = seen[0]?.images?.[0];
	assert.ok(linked);
	assert.deepEqual(readFileSync(linked.path), pdfBytes);
});
