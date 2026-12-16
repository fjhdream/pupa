import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type AgentMember,
	type EventBody,
	Handle,
	type HumanMember,
	type Message,
} from "../../../../packages/contract/src/events.ts";
import { newId } from "../../../../packages/contract/src/ids.ts";
import { defaultClaudePermissions } from "../../../../packages/contract/src/permissions.ts";
import {
	emptyRoom,
	type RoomState,
	reduceRoom,
} from "../../../../packages/contract/src/room.ts";
import type { Delivery } from "../../../../packages/contract/src/web-api.ts";
import {
	ArtifactName,
	Sha256,
} from "../../../../packages/contract/src/workspaces.ts";
import { buildRunPrompt } from "./prompt.ts";

const ana: HumanMember = {
	id: newId.member(),
	kind: "human",
	handle: Handle.parse("ana"),
	displayName: "Ana Lima",
	userId: newId.user(),
	role: "owner",
};

const claude: AgentMember = {
	id: newId.member(),
	kind: "agent",
	handle: Handle.parse("claude"),
	displayName: "Claude",
	agent: {
		runner: "claude-code",
		model: "claude-haiku-5-5",
		host: { kind: "server" },
		permissions: defaultClaudePermissions,
	},
};

const delivery: Delivery = {
	id: newId.delivery(),
	title: "Beta launch",
	brief: "Ship the beta by Friday.",
	ownerId: ana.id,
	createdAt: new Date().toISOString(),
};

function foldRoom(bodies: readonly EventBody[]): RoomState {
	return [
		{ kind: "member.joined" as const, member: ana },
		{ kind: "member.joined" as const, member: claude },
		...bodies,
	].reduce(
		(state, body) =>
			reduceRoom(state, {
				deliveryId: delivery.id,
				seq: state.lastSeq + 1,
				at: new Date(
					Date.UTC(2026, 11, 16, 12, 0, state.lastSeq + 1),
				).toISOString(),
				...body,
			}),
		emptyRoom,
	);
}

test("the prompt formats all 5 deliverable source kinds and documents pupa-deliverable", () => {
	const trigger: Message = {
		id: newId.message(),
		authorId: ana.id,
		body: "@claude 核对所有交付物",
		mentions: [claude.id],
	};
	const state = foldRoom([
		{
			kind: "artifact.published",
			artifact: {
				id: newId.artifact(),
				lineageKey: ArtifactName.parse("spec.md"),
				name: ArtifactName.parse("spec.md"),
				version: 1,
				parentArtifactId: null,
				source: {
					kind: "file",
					mediaType: "text/markdown",
					bytes: 42,
					sha256: Sha256.parse("a".repeat(64)),
				},
				createdBy: ana.id,
				runId: null,
				workspaceId: null,
			},
		},
		{
			kind: "artifact.published",
			artifact: {
				id: newId.artifact(),
				lineageKey: ArtifactName.parse("code/pr-42"),
				name: ArtifactName.parse("PR #42"),
				version: 1,
				parentArtifactId: null,
				source: {
					kind: "code-ref",
					provider: "github",
					repo: "org/pupa",
					ref: "feat/deliverables",
					commitSha: "1234567abcdef",
					prNumber: 42,
					url: "https://github.com/org/pupa/pull/42",
					diffStat: { files: 4, additions: 120, deletions: 18 },
				},
				createdBy: ana.id,
				runId: null,
				workspaceId: null,
			},
		},
		{
			kind: "artifact.published",
			artifact: {
				id: newId.artifact(),
				lineageKey: ArtifactName.parse("check/build"),
				name: ArtifactName.parse("Build"),
				version: 1,
				parentArtifactId: null,
				source: {
					kind: "check",
					command: "pnpm build",
					status: "passed",
					summary: "built in 2s",
				},
				createdBy: claude.id,
				runId: null,
				workspaceId: null,
			},
		},
		{
			kind: "artifact.published",
			artifact: {
				id: newId.artifact(),
				lineageKey: ArtifactName.parse("link/preview"),
				name: ArtifactName.parse("Preview"),
				version: 1,
				parentArtifactId: null,
				source: {
					kind: "link",
					url: "https://preview.example.com",
					category: "deploy",
				},
				createdBy: ana.id,
				runId: null,
				workspaceId: null,
			},
		},
		{
			kind: "artifact.published",
			artifact: {
				id: newId.artifact(),
				lineageKey: ArtifactName.parse("decision/auth"),
				name: ArtifactName.parse("Auth choice"),
				version: 1,
				parentArtifactId: null,
				source: {
					kind: "decision",
					statement: "Keep session cookies HttpOnly.",
				},
				createdBy: ana.id,
				runId: null,
				workspaceId: null,
			},
		},
		{ kind: "message.posted", message: trigger },
	]);

	const { prompt, systemPrompt } = buildRunPrompt({
		delivery,
		state,
		agent: claude,
		trigger,
	});
	assert.match(systemPrompt, /```pupa-deliverable/);
	assert.match(
		prompt,
		/spec\.md \(v1, text\/markdown, 42 bytes\) -> inbox\/spec\.md/,
	);
	assert.match(
		prompt,
		/code-ref github:org\/pupa@feat\/deliverables, PR #42, commit 1234567, diff \+120\/-18 \(4 files\), https:\/\/github\.com\/org\/pupa\/pull\/42/,
	);
	assert.match(
		prompt,
		/check passed, command: pnpm build, result: built in 2s/,
	);
	assert.match(prompt, /link:deploy, https:\/\/preview\.example\.com/);
	assert.match(prompt, /decision: Keep session cookies HttpOnly\./);
	assert.doesNotMatch(prompt, /-> inbox\/PR #42/);
});
