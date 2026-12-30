import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "../../../../packages/contract/src/ids.ts";
import { openGateway } from "../../gateway-testing.ts";
import { runMaintenanceCleanup } from "../../maintenance.ts";
import { at } from "../../run-queue-testing.ts";
import { sha256OfBytes } from "./index.ts";

test("claims whose objects are gone do not keep a newer image from its place", async (t) => {
	const { store, objectStore, deliveryId } = await openGateway(t);
	const bytes = new TextEncoder().encode("image");

	async function commitImage(createdAt: string) {
		const id = newId.image();
		const objectKey = objectStore.stagingKey(deliveryId, id);
		await store.insertImageClaim({
			id,
			deliveryId,
			uploaderId: newId.member(),
			name: "chart.png",
			mediaType: "image/png",
			bytes: bytes.byteLength,
			objectKey,
			status: "committed",
			createdAt,
			expiresAt: at(60),
		});
		return { id, objectKey };
	}

	// One sweep takes 16 claims.
	for (let index = 0; index < 16; index += 1) {
		await commitImage(at(-60 - index));
	}
	const live = await commitImage(at(0));
	await objectStore.putObject(live.objectKey, bytes, "image/png");

	const promoted = objectStore.assetBlobKey(deliveryId, sha256OfBytes(bytes));
	for (let sweep = 0; sweep < 12; sweep += 1) {
		await runMaintenanceCleanup({
			store,
			objectStore,
			nowMs: Date.parse(at(sweep)),
			isStopping: () => false,
		});
	}
	assert.equal(
		(await store.imageClaim(deliveryId, live.id))?.objectKey,
		promoted,
	);
	assert.deepEqual(await objectStore.readObject(promoted), Buffer.from(bytes));
});
