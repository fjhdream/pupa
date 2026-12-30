import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@pupa/contract/ids.ts";
import type { RoomWorkspaceState } from "@pupa/contract/room.ts";
import {
	isBusy,
	isSuperseded,
	type WorkspaceSync,
} from "./use-workspace-sync.ts";

const asked: RoomWorkspaceState = {
	id: newId.workspace(),
	memberId: newId.member(),
	backing: { kind: "remote-desk" },
	syncMode: "manual",
	remoteRevision: 1,
	lastSyncedAt: "2026-12-29T00:00:00.000Z",
	lastSyncError: null,
};
const synced = { ...asked, lastSyncedAt: "2026-12-29T00:01:00.000Z" };
const broken = { ...asked, lastSyncError: "冲突" };

test("a queued request lasts until the room mentions the workspace again", () => {
	const queued: WorkspaceSync = {
		kind: "queued",
		direction: "push",
		since: broken,
	};
	assert.equal(isSuperseded(queued, broken), false);
	assert.equal(isSuperseded(queued, { ...broken }), true);
});

test("an answer gives way to a later sync or a new sync error, not to a change of mode", () => {
	const failed: WorkspaceSync = {
		kind: "failed",
		error: { kind: "network" },
		since: asked,
	};
	assert.equal(isSuperseded(failed, { ...asked, syncMode: "auto" }), false);
	assert.equal(isSuperseded(failed, synced), true);
	assert.equal(isSuperseded(failed, broken), true);

	const afterError: WorkspaceSync = { ...failed, since: broken };
	assert.equal(
		isSuperseded(afterError, { ...broken, syncMode: "auto" }),
		false,
	);
	assert.equal(isSuperseded(afterError, asked), false);
	assert.equal(isSuperseded(afterError, synced), true);
});

test("only a request under way blocks the next one", () => {
	assert.equal(isBusy({ kind: "syncing", direction: "push" }), true);
	assert.equal(isBusy({ kind: "saving" }), true);
	assert.equal(
		isBusy({ kind: "queued", direction: "push", since: asked }),
		false,
	);
	assert.equal(isBusy({ kind: "idle" }), false);
});
