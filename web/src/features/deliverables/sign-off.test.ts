import assert from "node:assert/strict";
import { test } from "node:test";
import { type ArtifactId, newId } from "@pupa/contract/ids.ts";
import {
	emptyRoom,
	type RoomArtifactRecord,
	type RoomState,
} from "@pupa/contract/room.ts";
import { isStaleSignOff, signOffSnapshot } from "./sign-off.ts";

const at = "2026-12-29T00:00:00.000Z";
const author = newId.member();

function version(number: number): RoomArtifactRecord {
	return {
		id: newId.artifact(),
		lineageKey: "plan",
		name: "发布计划.md",
		version: number,
		parentArtifactId: null,
		source: {
			kind: "file",
			mediaType: "text/markdown",
			bytes: 12,
			sha256: "0".repeat(64),
		},
		createdBy: author,
		runId: null,
		workspaceId: null,
		publishedAt: at,
		seq: number,
	};
}

const [first, second] = [version(1), version(2)];

function room(accepted?: ArtifactId, files = [first, second]): RoomState {
	return {
		...emptyRoom,
		artifacts: new Map(files.map((file) => [file.id, file])),
		acceptedArtifacts: new Map(
			accepted === undefined
				? []
				: [
						[
							"plan",
							{
								artifactId: accepted,
								lineageKey: "plan",
								acceptedBy: author,
								acceptedAt: at,
								strategy: "manual",
							},
						],
					],
		),
	};
}

test("a confirmation holds while the room stays as it was", () => {
	const snapshot = signOffSnapshot(room(), [second.id], "两周计划");
	assert.equal(isStaleSignOff(snapshot, room(), "两周计划"), false);
	// Only the single-file sign-off depends on which version is final.
	assert.equal(isStaleSignOff(snapshot, room(first.id), "两周计划"), false);
});

test("a new version or a changed summary withdraws the confirmation", () => {
	const snapshot = signOffSnapshot(room(), [second.id], "两周计划");
	const updated = room(undefined, [first, second, version(3)]);
	assert.equal(isStaleSignOff(snapshot, updated, "两周计划"), true);
	assert.equal(isStaleSignOff(snapshot, room(), "三周计划"), true);
});

test("approving another version withdraws a single-file confirmation", () => {
	const snapshot = {
		...signOffSnapshot(room(first.id), [second.id], ""),
		acceptArtifacts: [
			{ artifactId: second.id, expectedAcceptedArtifactId: first.id },
		],
	};
	assert.equal(isStaleSignOff(snapshot, room(first.id), ""), false);
	assert.equal(isStaleSignOff(snapshot, room(second.id), ""), true);
	assert.equal(isStaleSignOff(snapshot, room(), ""), true);
});
