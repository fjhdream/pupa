import assert from "node:assert/strict";
import { test } from "node:test";
import { Handle, TimelineEvent } from "./events.ts";
import { newId } from "./ids.ts";
import {
	emptyRoom,
	latestArtifacts,
	reduceRoom,
	workspaceOfMember,
} from "./room.ts";
import {
	AgentWorkspace,
	ArtifactName,
	artifactNameFromHeader,
	cleanArtifactName,
	MountName,
	WorkspaceFileEntry,
	WorkspaceSyncDirective,
} from "./workspaces.ts";

const sha = (ch: string) => ch.repeat(64);

test("artifact names reject traversal and clean untrusted headers", () => {
	assert.equal(ArtifactName.safeParse("slides/deck.pptx").success, true);
	assert.equal(ArtifactName.safeParse("../secret.txt").success, false);
	assert.equal(ArtifactName.safeParse("/etc/passwd").success, false);
	assert.equal(ArtifactName.safeParse("dir\\file.docx").success, false);

	assert.equal(cleanArtifactName("../../报告/终稿.docx"), "报告/终稿.docx");
	assert.equal(cleanArtifactName("///"), "artifact.bin");
	assert.equal(
		artifactNameFromHeader(encodeURIComponent("audio/旁白 v2.wav")),
		"audio/旁白 v2.wav",
	);
});

test("workspace and room artifact events fold cleanly into RoomState", () => {
	const deliveryId = newId.delivery();
	const humanId = newId.member();
	const agentId = newId.member();
	const workspaceId = newId.workspace();
	const art1 = newId.artifact();
	const art2 = newId.artifact();
	const mountName = MountName.parse("slides-dir");

	const workspace = AgentWorkspace.parse({
		id: workspaceId,
		backing: { kind: "host-mount", mountName },
		syncMode: "manual",
	});

	const events: TimelineEvent[] = [
		TimelineEvent.parse({
			deliveryId,
			seq: 1,
			at: "2026-12-05T10:00:00.000Z",
			kind: "member.joined",
			member: {
				id: agentId,
				kind: "agent",
				handle: Handle.parse("designer"),
				displayName: "设计师",
				agent: {
					runner: "claude-code",
					model: "claude-sonnet-5-5",
					host: {
						kind: "machine",
						machineId: newId.machine(),
						machineName: "Studio Mac",
					},
					workspace,
				},
			},
		}),
		TimelineEvent.parse({
			deliveryId,
			seq: 2,
			at: "2026-12-05T10:01:00.000Z",
			kind: "artifact.published",
			artifact: {
				id: art1,
				lineageKey: "deck.pptx",
				name: "deck.pptx",
				version: 1,
				parentArtifactId: null,
				source: {
					kind: "file",
					mediaType:
						"application/vnd.openxmlformats-officedocument.presentationml.presentation",
					bytes: 4096,
					sha256: sha("a"),
				},
				createdBy: agentId,
				runId: null,
				workspaceId,
				summary: "初版 PPT",
			},
		}),
		TimelineEvent.parse({
			deliveryId,
			seq: 3,
			at: "2026-12-05T10:02:00.000Z",
			kind: "artifact.published",
			artifact: {
				id: art2,
				lineageKey: "deck.pptx",
				name: "deck.pptx",
				version: 2,
				parentArtifactId: art1,
				source: {
					kind: "file",
					mediaType:
						"application/vnd.openxmlformats-officedocument.presentationml.presentation",
					bytes: 5120,
					sha256: sha("b"),
				},
				createdBy: agentId,
				runId: null,
				workspaceId,
			},
		}),
		TimelineEvent.parse({
			deliveryId,
			seq: 4,
			at: "2026-12-05T10:03:00.000Z",
			kind: "artifact.accepted",
			artifactId: art2,
			lineageKey: "deck.pptx",
			acceptedBy: humanId,
			strategy: "manual",
			note: "确认采用终稿",
		}),
		TimelineEvent.parse({
			deliveryId,
			seq: 5,
			at: "2026-12-05T10:04:00.000Z",
			kind: "workspace.updated",
			workspaceId,
			memberId: agentId,
			syncMode: "auto",
			remoteRevision: 3,
			lastSyncedAt: "2026-12-05T10:04:00.000Z",
		}),
	];

	const state = events.reduce(reduceRoom, emptyRoom);

	const memberWorkspace = workspaceOfMember(state, agentId);
	assert.ok(memberWorkspace);
	assert.equal(memberWorkspace.id, workspaceId);
	assert.equal(memberWorkspace.syncMode, "auto");
	assert.equal(memberWorkspace.remoteRevision, 3);
	assert.equal(memberWorkspace.lastSyncedAt, "2026-12-05T10:04:00.000Z");

	const latest = latestArtifacts(state);
	assert.equal(latest.length, 1);
	assert.equal(latest[0]?.id, art2);
	assert.equal(latest[0]?.version, 2);

	const accepted = state.acceptedArtifacts.get("deck.pptx");
	assert.ok(accepted);
	assert.equal(accepted.artifactId, art2);
	assert.equal(accepted.strategy, "manual");
	assert.equal(accepted.note, "确认采用终稿");

	assert.equal(
		state.items.filter((item) => item.kind === "artifact").length,
		2,
	);

	const revised = reduceRoom(
		state,
		TimelineEvent.parse({
			deliveryId,
			seq: 6,
			at: "2026-12-05T10:05:00.000Z",
			kind: "artifact.accepted",
			artifactId: art1,
			lineageKey: "deck.pptx",
			acceptedBy: humanId,
			strategy: "manual",
		}),
	);
	assert.deepEqual(
		revised.items.filter((item) => item.kind === "acceptance"),
		[
			{
				kind: "acceptance",
				seq: 4,
				at: "2026-12-05T10:03:00.000Z",
				artifactId: art2,
				acceptedBy: humanId,
				previousId: null,
			},
			{
				kind: "acceptance",
				seq: 6,
				at: "2026-12-05T10:05:00.000Z",
				artifactId: art1,
				acceptedBy: humanId,
				previousId: art2,
			},
		],
	);
	assert.equal(revised.acceptedArtifacts.get("deck.pptx")?.artifactId, art1);

	const directive = WorkspaceSyncDirective.parse({
		pullDesk: true,
		pullArtifacts: "latest",
		pushDesk: true,
		publishOutbox: true,
	});
	assert.equal(directive.publishOutbox, true);

	const regularEntry = WorkspaceFileEntry.parse({
		path: "notes.md",
		bytes: 12,
		sha256: sha("c"),
		mediaType: "text/markdown",
	});
	assert.equal(regularEntry.executable, undefined);

	const execEntry = WorkspaceFileEntry.parse({
		path: "build.sh",
		bytes: 32,
		sha256: sha("d"),
		mediaType: "application/octet-stream",
		executable: true,
	});
	assert.equal(execEntry.executable, true);
});
