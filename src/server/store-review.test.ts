import assert from "node:assert/strict";
import { test } from "node:test";
import { Handle } from "../../packages/contract/src/events.ts";
import { newId } from "../../packages/contract/src/ids.ts";
import {
	ArtifactName,
	Sha256,
} from "../../packages/contract/src/workspaces.ts";
import { defaultOrgId } from "./store.ts";
import { at, delivery, person, stores } from "./store-test-helpers.ts";

for (const { name, open } of stores) {
	test(`${name} lists review status newest first within the caller's rooms and org`, async (t) => {
		const { store, reopen } = await open();
		t.after(() => store.close());
		const ana = person("ana", true);
		const bo = person("bo");
		await store.createInitialAdmin(ana, at(1));
		await store.insertUser(bo, at(1));
		const team = { id: newId.org(), name: "team", createdAt: at(1) };
		await store.createOrg(team, bo.user.id);
		const older = delivery("older", at(1), team.id);
		const newer = delivery("newer", at(2), team.id);
		const home = delivery("home", at(3));
		for (const room of [older, newer, home]) {
			await store.insertDelivery(room);
		}
		for (const room of [older, home]) {
			await store.insertEvents([
				{
					deliveryId: room.id,
					seq: 1,
					at: at(4),
					kind: "member.joined",
					member: {
						id: newId.member(),
						kind: "human",
						userId: bo.user.id,
						handle: Handle.parse("bo"),
						displayName: "bo",
						role: "member",
					},
				},
			]);
		}

		const working = { ...home, reviewStatus: "working" };
		const review = { ...newer, reviewStatus: "review" };
		const final = { ...older, reviewStatus: "final" };
		const publish = (room: typeof older, name: ArtifactName) =>
			store.insertRoomArtifact({
				id: newId.artifact(),
				deliveryId: room.id,
				lineageKey: name,
				name,
				mediaType: "text/markdown",
				bytes: 10,
				sha256: Sha256.parse("a".repeat(64)),
				objectKey: `private/${room.id}`,
				createdBy: room.ownerId,
				runId: null,
				workspaceId: null,
				createdAt: at(5),
			});
		const accept = (
			artifact: Awaited<ReturnType<typeof publish>>,
			seq: number,
		) =>
			store.insertEvents([
				{
					kind: "artifact.accepted",
					deliveryId: artifact.deliveryId,
					seq,
					at: at(6),
					artifactId: artifact.id,
					lineageKey: artifact.lineageKey,
					acceptedBy: artifact.createdBy,
					strategy: "manual",
				},
			]);
		const draft = ArtifactName.parse("draft.md");
		const first = await publish(older, draft);
		await publish(newer, draft);
		await accept(first, 2);

		assert.deepEqual(await store.deliveriesInOrg(team.id), [review, final]);
		assert.deepEqual(await store.deliveriesInOrgFor(team.id, bo.user.id), [
			final,
		]);
		assert.deepEqual(await store.deliveriesInOrgFor(defaultOrgId, bo.user.id), [
			working,
		]);
		assert.deepEqual(await store.deliveriesInOrgFor(team.id, ana.user.id), []);
		assert.deepEqual(await store.deliveriesForUser(bo.user.id), [
			working,
			final,
		]);
		assert.deepEqual(await store.delivery(newer.id), newer);

		const status = async () =>
			(await store.deliveriesInOrgFor(team.id, bo.user.id))[0]?.reviewStatus;
		const second = await publish(older, draft);
		assert.equal(await status(), "review");
		const notes = await publish(older, ArtifactName.parse("notes.md"));
		await accept(second, 3);
		assert.equal(await status(), "review");
		await accept(notes, 4);
		assert.equal(await status(), "final");
		await accept(first, 5);
		assert.equal(await status(), "review");
		await accept(second, 6);
		await store.close();

		const again = await reopen();
		t.after(() => again.close());
		assert.deepEqual(await again.deliveriesForUser(bo.user.id), [
			working,
			final,
		]);
	});
}
