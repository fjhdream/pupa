import assert from "node:assert/strict";
import { test } from "node:test";
import { Handle } from "../../packages/contract/src/events.ts";
import { newId } from "../../packages/contract/src/ids.ts";
import { emptyRoom, reduceRoom } from "../../packages/contract/src/room.ts";
import {
	ArtifactName,
	Sha256,
} from "../../packages/contract/src/workspaces.ts";
import { deserializeRoomState, serializeRoomState } from "./room-snapshot.ts";
import { defaultOrgId } from "./store.ts";
import { at, delivery, person, stores } from "./store-test-helpers.ts";

for (const { name, open } of stores) {
	test(`${name} lists review status newest first within the caller's rooms and org`, async (t) => {
		const { store, reopen } = await open();
		t.after(() => store.close());
		const ana = person("ana", true);
		const bo = person("bo");
		await store.insertUser(ana, at(1));
		await store.addOrgMember(defaultOrgId, ana.user.id, "owner", at(1));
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

	test(`${name} projects edition lifecycle, non-file artifacts, snapshots, and backfillReadModels`, async (t) => {
		const { store } = await open();
		t.after(() => store.close());
		const ana = person("ana", true);
		await store.insertUser(ana, at(1));
		await store.addOrgMember(defaultOrgId, ana.user.id, "owner", at(1));
		const room = delivery("editions-room", at(2));
		await store.insertDelivery(room);
		const anaMemberId = room.ownerId;
		await store.insertEvents([
			{
				deliveryId: room.id,
				seq: 1,
				at: at(3),
				kind: "member.joined",
				member: {
					id: anaMemberId,
					kind: "human",
					userId: ana.user.id,
					handle: Handle.parse("ana"),
					displayName: "Ana",
					role: "owner",
				},
			},
		]);

		async function listed() {
			return (await store.deliveriesForUser(ana.user.id)).find(
				(item) => item.id === room.id,
			);
		}
		assert.equal((await listed())?.reviewStatus, "working");
		assert.equal((await listed())?.latestEditionNumber, undefined);

		await store.insertEvents([
			{
				deliveryId: room.id,
				seq: 2,
				at: at(4),
				kind: "delivery.review_requested",
				requestedBy: anaMemberId,
				summary: "Ready for sign-off",
			},
		]);
		assert.equal((await listed())?.reviewStatus, "review");

		const edition1Id = newId.edition();
		await store.insertEvents([
			{
				deliveryId: room.id,
				seq: 3,
				at: at(5),
				kind: "edition.finalized",
				edition: {
					id: edition1Id,
					number: 1,
					summary: "First edition",
					artifactIds: [],
					basedOnEditionId: null,
				},
				finalizedBy: anaMemberId,
				strategy: "manual",
			},
		]);
		assert.equal((await listed())?.reviewStatus, "final");
		assert.equal((await listed())?.latestEditionNumber, 1);

		await store.insertEvents([
			{
				deliveryId: room.id,
				seq: 4,
				at: at(6),
				kind: "message.posted",
				message: {
					id: newId.message(),
					authorId: anaMemberId,
					body: "Thanks everyone!",
					mentions: [],
				},
			},
		]);
		assert.equal((await listed())?.reviewStatus, "final");

		const prArtifactId = newId.artifact();
		await store.insertEvents([
			{
				deliveryId: room.id,
				seq: 5,
				at: at(7),
				kind: "artifact.published",
				artifact: {
					id: prArtifactId,
					lineageKey: ArtifactName.parse("code/pr-99"),
					name: ArtifactName.parse("PR #99"),
					version: 1,
					parentArtifactId: null,
					source: {
						kind: "code-ref",
						provider: "github",
						repo: "org/pupa",
						ref: "feat/editions",
						prNumber: 99,
						url: "https://github.com/org/pupa/pull/99",
					},
					createdBy: anaMemberId,
					runId: null,
					workspaceId: null,
				},
			},
		]);
		assert.equal((await listed())?.reviewStatus, "review");
		assert.equal((await listed())?.latestEditionNumber, 1);
		const storedArtifact = await store.roomArtifact(room.id, prArtifactId);
		assert.equal(storedArtifact?.source.kind, "code-ref");
		assert.equal(storedArtifact?.objectKey, null);
		assert.deepEqual(await store.latestRoomArtifacts(room.id), []);

		const edition2Id = newId.edition();
		await store.insertEvents([
			{
				deliveryId: room.id,
				seq: 6,
				at: at(8),
				kind: "edition.finalized",
				edition: {
					id: edition2Id,
					number: 2,
					summary: "Second edition with PR",
					artifactIds: [prArtifactId],
					basedOnEditionId: edition1Id,
				},
				finalizedBy: anaMemberId,
				strategy: "manual",
			},
		]);
		assert.equal((await listed())?.reviewStatus, "final");
		assert.equal((await listed())?.latestEditionNumber, 2);

		await store.insertEvents([
			{
				deliveryId: room.id,
				seq: 7,
				at: at(9),
				kind: "artifact.accepted",
				artifactId: prArtifactId,
				lineageKey: ArtifactName.parse("code/pr-99"),
				acceptedBy: anaMemberId,
				strategy: "manual",
			},
		]);
		assert.equal((await listed())?.reviewStatus, "final");

		await store.insertEvents([
			{
				deliveryId: room.id,
				seq: 8,
				at: at(10),
				kind: "delivery.reopened",
				reopenedBy: anaMemberId,
				fromEditionId: edition2Id,
				reason: "Need follow-up check",
			},
		]);
		assert.equal((await listed())?.reviewStatus, "review");
		assert.equal((await listed())?.latestEditionNumber, 2);

		const allEvents = await store.eventsAfter(room.id, 0);
		const reduced = allEvents.reduce(reduceRoom, emptyRoom);
		const roundTripped = deserializeRoomState(serializeRoomState(reduced));
		assert.deepEqual(roundTripped, reduced);

		const legacyPayload = JSON.stringify({
			version: 1,
			lastSeq: 1,
			members: reduced.members,
			items: [reduced.items[0]],
			runs: [],
		});
		const legacyState = deserializeRoomState(legacyPayload);
		assert.equal(legacyState.editions.size, 0);
		assert.deepEqual(legacyState.deliveryReview, { kind: "working" });
		assert.equal(legacyState.hasEditionLifecycle, false);
	});
}
