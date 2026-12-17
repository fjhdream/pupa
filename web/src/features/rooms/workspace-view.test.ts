import assert from "node:assert/strict";
import { test } from "node:test";
import { MemberId, WorkspaceId } from "@pupa/contract/ids.ts";
import {
	emptyRoom,
	type RoomState,
	type RoomWorkspaceState,
} from "@pupa/contract/room.ts";
import { listDate } from "../../format.ts";
import {
	defaultWorkspaceOpen,
	formatLastSynced,
	hasWorkspaceSyncError,
	workspaceStatus,
	workspaceSyncFault,
} from "./workspace-view.ts";

function makeWorkspace(
	overrides: Partial<RoomWorkspaceState> = {},
): RoomWorkspaceState {
	return {
		id: WorkspaceId.parse("wsp_0000000000000001"),
		memberId: MemberId.parse("mem_0000000000000001"),
		backing: { kind: "remote-desk" },
		syncMode: "auto",
		remoteRevision: 0,
		lastSyncedAt: null,
		lastSyncError: null,
		...overrides,
	};
}

function stateWithWorkspaces(workspaces: RoomWorkspaceState[]): RoomState {
	return {
		...emptyRoom,
		workspaces: new Map(
			workspaces.map((workspace) => [workspace.id, workspace]),
		),
	};
}

test("workspaceStatus derives auto-ok, manual, SSE error, and local error precedence", () => {
	const autoOk = makeWorkspace({ syncMode: "auto", lastSyncError: null });
	assert.deepEqual(workspaceStatus(autoOk, null), { kind: "auto-ok" });

	const manual = makeWorkspace({ syncMode: "manual", lastSyncError: null });
	assert.deepEqual(workspaceStatus(manual, null), { kind: "manual" });

	const sseErrorAuto = makeWorkspace({
		syncMode: "auto",
		lastSyncError: "工作区同步失败：远端冲突",
	});
	assert.deepEqual(workspaceStatus(sseErrorAuto, null), {
		kind: "error",
		message: "工作区同步失败：远端冲突",
	});

	const sseErrorManual = makeWorkspace({
		syncMode: "manual",
		lastSyncError: "工作区同步失败：对象不可用",
	});
	assert.deepEqual(workspaceStatus(sseErrorManual, null), {
		kind: "error",
		message: "工作区同步失败：对象不可用",
	});

	assert.deepEqual(workspaceStatus(sseErrorAuto, "手动推送返回 409"), {
		kind: "error",
		message: "手动推送返回 409",
	});
	assert.deepEqual(workspaceStatus(manual, "网络中断"), {
		kind: "error",
		message: "网络中断",
	});

	const cleared = makeWorkspace({ syncMode: "auto", lastSyncError: null });
	assert.deepEqual(workspaceStatus(cleared, null), { kind: "auto-ok" });
});

test("defaultWorkspaceOpen collapses healthy auto and manual workspaces and opens only error states", () => {
	assert.equal(defaultWorkspaceOpen({ kind: "auto-ok" }), false);
	assert.equal(defaultWorkspaceOpen({ kind: "manual" }), false);
	assert.equal(
		defaultWorkspaceOpen({ kind: "error", message: "同步失败" }),
		true,
	);
});

test("hasWorkspaceSyncError reflects whether any workspace carries an active sync error", () => {
	assert.equal(hasWorkspaceSyncError(emptyRoom), false);

	const healthyA = makeWorkspace({
		id: WorkspaceId.parse("wsp_0000000000000001"),
		lastSyncError: null,
	});
	const healthyB = makeWorkspace({
		id: WorkspaceId.parse("wsp_0000000000000002"),
		syncMode: "manual",
		lastSyncError: null,
	});
	assert.equal(
		hasWorkspaceSyncError(stateWithWorkspaces([healthyA, healthyB])),
		false,
	);

	const failingB = makeWorkspace({
		id: WorkspaceId.parse("wsp_0000000000000002"),
		lastSyncError: "远端冲突",
	});
	assert.equal(
		hasWorkspaceSyncError(stateWithWorkspaces([healthyA, failingB])),
		true,
	);

	const recoveredB = { ...failingB, lastSyncError: null };
	assert.equal(
		hasWorkspaceSyncError(stateWithWorkspaces([healthyA, recoveredB])),
		false,
	);
});

test("formatLastSynced renders empty state and formatted relative dates", () => {
	const now = new Date("2026-05-10T14:30:00Z");
	assert.equal(formatLastSynced(null, now), "尚未同步");

	const sameDay = "2026-05-10T12:15:00Z";
	assert.equal(
		formatLastSynced(sameDay, now),
		`上次同步 ${listDate(sameDay, now)}`,
	);

	const earlierThisYear = "2026-03-02T08:00:00Z";
	assert.equal(
		formatLastSynced(earlierThisYear, now),
		`上次同步 ${listDate(earlierThisYear, now)}`,
	);

	const priorYear = "2025-11-20T08:00:00Z";
	assert.equal(
		formatLastSynced(priorYear, now),
		`上次同步 ${listDate(priorYear, now)}`,
	);
});

test("workspaceSyncFault builds a ui-visible workspace_sync system fault", () => {
	const message = "工作区同步失败：manifest 冲突";
	assert.deepEqual(workspaceSyncFault(message), {
		kind: "workspace_sync",
		visibility: "ui-visible",
		faultClass: "system",
		code: "sync_failed",
		surfaceMessage: message,
		uiMessageShown: message,
		primarySlice: "workspaces",
	});
});
