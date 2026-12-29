import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { newId } from "../../../../packages/contract/src/ids.ts";
import { MessageImage } from "../../../../packages/contract/src/images.ts";
import { Sha256 } from "../../../../packages/contract/src/workspaces.ts";
import { startFakeS3Server } from "../../test-s3.ts";
import { magicMatches } from "./images.ts";
import {
	createDirectoryObjectStore,
	createS3ObjectStore,
} from "./object-store.ts";

const tempDirs: string[] = [];
after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

test("S3 object store installs staging lifecycle rules, presigns direct PUT/GET, checks magic via Range, and promotes committed claims", async (t) => {
	const s3 = await startFakeS3Server();
	const store = await createS3ObjectStore({
		endpoint: s3.endpoint,
		bucket: s3.bucket,
		region: s3.region,
		accessKeyId: s3.accessKeyId,
		secretAccessKey: s3.secretAccessKey,
		stagingExpirationDays: 1,
	});
	t.after(async () => {
		await store.close();
		await s3.close();
	});

	assert.match(s3.lifecycleXml() ?? "", /<Prefix>staging\/<\/Prefix>/);
	assert.match(s3.lifecycleXml() ?? "", /<Days>1<\/Days>/);

	const deliveryId = newId.delivery();
	const committedId = newId.image();
	const abandonedId = newId.image();
	const stagingKey = store.stagingKey(deliveryId, committedId);
	const committedKey = store.committedKey(deliveryId, committedId);
	const abandonedKey = store.stagingKey(deliveryId, abandonedId);

	const upload = await store.presignUpload({
		objectKey: stagingKey,
		mediaType: "image/png",
		bytes: png.byteLength,
	});
	const putRes = await fetch(upload.url, {
		method: upload.method,
		headers: upload.headers,
		body: png,
	});
	assert.equal(putRes.status, 200);

	const abandonedUpload = await store.presignUpload({
		objectKey: abandonedKey,
		mediaType: "image/png",
		bytes: png.byteLength,
	});
	assert.equal(
		(
			await fetch(abandonedUpload.url, {
				method: "PUT",
				headers: abandonedUpload.headers,
				body: png,
			})
		).status,
		200,
	);

	const head = await store.inspectObject(stagingKey);
	assert.ok(head !== undefined);
	assert.equal(head.bytes, png.byteLength);
	assert.equal(magicMatches("image/png", head.headerBytes), true);

	assert.equal(await store.copyObject(stagingKey, committedKey), true);
	await store.deleteObject(stagingKey);
	assert.equal(s3.runLifecycleExpiration(), 1);
	assert.deepEqual(s3.objectKeys(), [committedKey]);

	const image = MessageImage.parse({
		id: committedId,
		name: "架构图.png",
		mediaType: "image/png",
		bytes: png.byteLength,
	});
	const download = await store.presignDownload({
		objectKey: committedKey,
		image,
	});
	assert.equal(download?.kind, "redirect");
	if (download?.kind !== "redirect") return;
	const getRes = await fetch(download.url);
	assert.equal(getRes.status, 200);
	assert.equal(getRes.headers.get("content-type"), "image/png");
	assert.match(getRes.headers.get("content-disposition") ?? "", /inline;/);
	assert.deepEqual(Buffer.from(await getRes.arrayBuffer()), png);
});

test("directory object store verifies transfer tickets, promotes claims, and reclaims expired staging files", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-obj-dir-"));
	tempDirs.push(dir);
	const clock = 1_000_000;
	const store = createDirectoryObjectStore({
		dataDir: dir,
		stagingTtlMs: 500,
		sweepIntervalMs: 0,
		now: () => clock,
	});
	t.after(() => store.close());

	const deliveryId = newId.delivery();
	const keptId = newId.image();
	const staleId = newId.image();
	const keptStaging = store.stagingKey(deliveryId, keptId);
	const keptCommitted = store.committedKey(deliveryId, keptId);
	const staleStaging = store.stagingKey(deliveryId, staleId);

	const presigned = await store.presignUpload({
		objectKey: keptStaging,
		mediaType: "image/png",
		bytes: png.byteLength,
		expiresInSeconds: 60,
	});
	const token = presigned.url.split("/").at(-1) ?? "";
	const ticket = store.verifyTransferToken?.(token, clock);
	assert.equal(ticket?.action, "put");
	assert.equal(
		store.verifyTransferToken?.(`${token}tampered`, clock),
		undefined,
	);
	assert.equal(store.verifyTransferToken?.(token, clock + 61_000), undefined);

	await store.putObject(keptStaging, png, "image/png");
	await store.putObject(staleStaging, png, "image/png");
	assert.equal(await store.copyObject(keptStaging, keptCommitted), true);
	await store.deleteObject(keptStaging);

	const swept = await store.sweepExpiredStaging?.(Date.now() + 1_000);
	assert.equal(swept, 1);
	assert.equal(await store.readObject(staleStaging), undefined);
	assert.deepEqual(
		Buffer.from((await store.readObject(keptCommitted)) ?? []),
		png,
	);
});

test("directory and S3 object stores store, inspect, read, and delete artifacts and workspace blobs with arbitrary media types", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-obj-ws-"));
	tempDirs.push(dir);
	const s3 = await startFakeS3Server();
	const stores = [
		createDirectoryObjectStore({ dataDir: dir, sweepIntervalMs: 0 }),
		await createS3ObjectStore({
			endpoint: s3.endpoint,
			bucket: s3.bucket,
			region: s3.region,
			accessKeyId: s3.accessKeyId,
			secretAccessKey: s3.secretAccessKey,
		}),
	];
	t.after(async () => {
		for (const store of stores) await store.close();
		await s3.close();
	});

	const deliveryId = newId.delivery();
	const artifactId = newId.artifact();
	const workspaceId = newId.workspace();
	const pptxBytes = Buffer.from("PK\x03\x04fake-pptx-payload");
	const pdfBytes = Buffer.from("%PDF-1.7\nworkspace-blob");
	const blobSha = Sha256.parse(
		createHash("sha256").update(pdfBytes).digest("hex"),
	);
	const emptySha = Sha256.parse(
		createHash("sha256").update(Buffer.alloc(0)).digest("hex"),
	);

	for (const store of stores) {
		const artifactKey = store.artifactKey(deliveryId, artifactId);
		assert.equal(artifactKey, `artifacts/${deliveryId}/${artifactId}`);
		await store.putObject(
			artifactKey,
			pptxBytes,
			"application/vnd.openxmlformats-officedocument.presentationml.presentation",
		);
		const artifactHead = await store.inspectObject(artifactKey, 8);
		assert.equal(artifactHead?.bytes, pptxBytes.byteLength);
		assert.deepEqual(
			Buffer.from(artifactHead?.headerBytes ?? []),
			pptxBytes.subarray(0, 8),
		);
		assert.deepEqual(
			Buffer.from((await store.readObject(artifactKey)) ?? []),
			pptxBytes,
		);
		const download = await store.streamObject(artifactKey);
		assert.ok(download);
		assert.equal(download.bytes, pptxBytes.byteLength);
		assert.deepEqual(
			Buffer.from(await new Response(download.body).arrayBuffer()),
			pptxBytes,
		);
		await store.deleteObject(artifactKey);
		assert.equal(await store.readObject(artifactKey), undefined);
		assert.equal(await store.streamObject(artifactKey), undefined);
		assert.equal(await store.inspectObject(artifactKey), undefined);

		const blobKey = store.workspaceBlobKey(workspaceId, blobSha);
		assert.equal(blobKey, `workspaces/${workspaceId}/blobs/${blobSha}`);
		await store.putObject(blobKey, pdfBytes, "application/pdf");
		const blobHead = await store.inspectObject(blobKey, 8);
		assert.equal(blobHead?.bytes, pdfBytes.byteLength);
		assert.deepEqual(
			Buffer.from(blobHead?.headerBytes ?? []),
			pdfBytes.subarray(0, 8),
		);
		assert.deepEqual(
			Buffer.from((await store.readObject(blobKey)) ?? []),
			pdfBytes,
		);
		await store.deleteObject(blobKey);
		assert.equal(await store.readObject(blobKey), undefined);

		const emptyKey = store.workspaceBlobKey(workspaceId, emptySha);
		await store.putObject(emptyKey, new Uint8Array(0), "text/plain");
		const emptyHead = await store.inspectObject(emptyKey);
		assert.equal(emptyHead?.bytes, 0);
		assert.equal((await store.readObject(emptyKey))?.byteLength, 0);
		const empty = await store.streamObject(emptyKey);
		assert.ok(empty);
		assert.equal(empty.bytes, 0);
		assert.equal(await new Response(empty.body).text(), "");
		await store.deleteObject(emptyKey);
	}

	const dirStore = stores[0];
	assert.ok(dirStore !== undefined);
	await assert.rejects(
		dirStore.putObject(
			`workspaces/${workspaceId}/blobs/not-a-sha256`,
			pdfBytes,
			"application/pdf",
		),
	);
	await assert.rejects(
		dirStore.putObject(
			"artifacts/../escape/file",
			pptxBytes,
			"application/octet-stream",
		),
	);
});
