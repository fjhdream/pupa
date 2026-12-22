import assert from "node:assert/strict";
import { test } from "node:test";
import { type EventBody, Handle, type TimelineEvent } from "./events.ts";
import { newId } from "./ids.ts";
import { defaultClaudePermissions } from "./permissions.ts";
import {
	editionContributors,
	effectiveReviewStatus,
	emptyRoom,
	latestEdition,
	orderedEditions,
	type RoomState,
	reduceRoom,
	runsReadBy,
} from "./room.ts";
import { workspaceSyncFailurePrefix } from "./workspaces.ts";

const deliveryId = newId.delivery();
const owner = {
	id: newId.member(),
	kind: "human",
	handle: Handle.parse("ana"),
	displayName: "Ana",
	userId: newId.user(),
	role: "owner",
} as const;
const agent = {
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
} as const;
const triggerId = newId.message();
const runId = newId.run();

const timeline = (bodies: EventBody[]): TimelineEvent[] =>
	bodies.map((body, index) => ({
		deliveryId,
		seq: index + 1,
		at: new Date(Date.UTC(2026, 10, 24, 0, 0, index)).toISOString(),
		...body,
	}));

const fold = (events: TimelineEvent[], from: RoomState = emptyRoom) =>
	events.reduce(reduceRoom, from);

const conversation = timeline([
	{ kind: "member.joined", member: owner },
	{ kind: "member.joined", member: agent },
	{
		kind: "message.posted",
		message: {
			id: triggerId,
			authorId: owner.id,
			body: "@claude go",
			mentions: [agent.id],
		},
	},
	{
		kind: "run.queued",
		run: { id: runId, agentId: agent.id, triggerMessageId: triggerId },
	},
	{ kind: "run.started", runId },
	{ kind: "run.progress", runId, step: { kind: "note", text: "looking" } },
	{
		kind: "run.finished",
		runId,
		outcome: { kind: "cancelled" },
	},
]);

test("folds members, messages, and runs into one ordered stream", () => {
	const state = fold(conversation);

	assert.equal(state.lastSeq, 7);
	assert.deepEqual(
		state.members.map((member) => member.handle),
		["ana", "claude"],
	);
	assert.deepEqual(
		state.items.map((item) => [item.kind, item.seq]),
		[
			["joined", 1],
			["joined", 2],
			["message", 3],
			["run", 4],
		],
	);
	assert.deepEqual(state.runs.get(runId), {
		id: runId,
		agentId: agent.id,
		triggerMessageId: triggerId,
		queuedAt: conversation[3]?.at,
		steps: [{ kind: "note", text: "looking" }],
		nextBatch: 0,
		status: {
			kind: "finished",
			startedAt: conversation[4]?.at,
			finishedAt: conversation[6]?.at,
			outcome: { kind: "cancelled" },
		},
	});
});

test("a run cancelled before it started has no start time", () => {
	const withoutStart = conversation.filter(
		(event) => event.kind !== "run.started" && event.kind !== "run.progress",
	);
	const state = fold(withoutStart);

	assert.deepEqual(state.runs.get(runId)?.status, {
		kind: "finished",
		startedAt: null,
		finishedAt: conversation[6]?.at,
		outcome: { kind: "cancelled" },
	});
});

test("an event at or below the last seq leaves the state unchanged", () => {
	const state = fold(conversation);

	assert.equal(fold(conversation, state), state);
	assert.equal(fold(conversation.slice(2, 4), state), state);
});

test("a field patch updates the agreement and adds no timeline row", () => {
	const state = fold(conversation);
	const patched = fold(
		[
			{
				deliveryId,
				seq: 8,
				at: "2026-11-24T00:00:08.000Z",
				kind: "context.patched",
				authorId: owner.id,
				patches: [
					{
						op: "set",
						field: "focus",
						value: "周五中午前，发布付费功能的内测版",
					},
					{ op: "append", field: "constraints", value: "不能动正式环境" },
				],
			},
		],
		state,
	);

	assert.equal(patched.lastSeq, 8);
	assert.equal(patched.items.length, state.items.length);
	assert.equal(patched.context.focus, "周五中午前，发布付费功能的内测版");
	assert.deepEqual(patched.context.constraints, ["不能动正式环境"]);
	assert.equal(patched.context.goal, "");
});

test("folding a prefix then the rest equals folding everything once", () => {
	const prefix = fold(conversation.slice(0, 4));

	assert.deepEqual(fold(conversation, prefix), fold(conversation));
});

test("a run reads other agents that were still going when it started", () => {
	const other = {
		...agent,
		id: newId.member(),
		handle: Handle.parse("alice"),
		displayName: "Alice",
	};
	const otherRun = newId.run();
	const asker = newId.run();
	const state = fold(
		timeline([
			{ kind: "member.joined", member: owner },
			{ kind: "member.joined", member: agent },
			{ kind: "member.joined", member: other },
			{
				kind: "message.posted",
				message: {
					id: triggerId,
					authorId: owner.id,
					body: "@claude go",
					mentions: [agent.id],
				},
			},
			{
				kind: "run.queued",
				run: {
					id: otherRun,
					agentId: other.id,
					triggerMessageId: triggerId,
				},
			},
			{ kind: "run.started", runId: otherRun },
			{
				kind: "run.progress",
				runId: otherRun,
				step: { kind: "note", text: "still working" },
			},
			{
				kind: "run.queued",
				run: { id: asker, agentId: agent.id, triggerMessageId: triggerId },
			},
			{ kind: "run.started", runId: asker },
		]),
	);
	const started = state.runs.get(asker);
	assert.ok(started);
	assert.deepEqual(
		runsReadBy(state, started).map((run) => run.id),
		[otherRun],
	);

	const finished = fold(
		[
			{
				deliveryId,
				seq: state.lastSeq + 1,
				at: "2026-11-24T00:00:20.000Z",
				kind: "run.finished",
				runId: otherRun,
				outcome: { kind: "cancelled" },
			},
		],
		state,
	);
	const askerAfter = finished.runs.get(asker);
	assert.ok(askerAfter);
	assert.deepEqual(
		runsReadBy(finished, askerAfter).map((run) => run.id),
		[otherRun],
	);

	const doneBefore = fold(
		timeline([
			{ kind: "member.joined", member: owner },
			{ kind: "member.joined", member: other },
			{ kind: "member.joined", member: agent },
			{
				kind: "message.posted",
				message: {
					id: triggerId,
					authorId: owner.id,
					body: "@claude go",
					mentions: [agent.id],
				},
			},
			{
				kind: "run.queued",
				run: {
					id: otherRun,
					agentId: other.id,
					triggerMessageId: triggerId,
				},
			},
			{ kind: "run.started", runId: otherRun },
			{
				kind: "run.finished",
				runId: otherRun,
				outcome: { kind: "cancelled" },
			},
			{
				kind: "run.queued",
				run: { id: asker, agentId: agent.id, triggerMessageId: triggerId },
			},
			{ kind: "run.started", runId: asker },
		]),
	);
	const late = doneBefore.runs.get(asker);
	assert.ok(late);
	assert.deepEqual(runsReadBy(doneBefore, late), []);
});

test("a run reads only other agents' runs that had started and had not ended", () => {
	const before = "2026-11-24T11:59:59.000Z";
	const noon = "2026-11-24T12:00:00.000Z";
	const after = "2026-11-24T12:00:01.000Z";
	const asker = newId.run();
	const runId = newId.run();
	const other = { ...agent, id: newId.member(), handle: Handle.parse("alice") };

	interface Step {
		at: string;
		body: EventBody;
	}
	function startedAt(at: string): Step {
		return { at, body: { kind: "run.started", runId } };
	}
	function endedAt(at: string): Step {
		return {
			at,
			body: { kind: "run.finished", runId, outcome: { kind: "cancelled" } },
		};
	}
	const waiting: Step = {
		at: noon,
		body: { kind: "run.waiting", runId, since: noon, deadline: after },
	};
	const recovering: Step = {
		at: noon,
		body: { kind: "run.recovering", runId },
	};
	const askerStarts: Step = {
		at: noon,
		body: { kind: "run.started", runId: asker },
	};
	// What the asker reads when the other run goes through these steps.
	function read(agentId: typeof agent.id, steps: Step[]) {
		const queued = [
			{ id: asker, agentId: agent.id, triggerMessageId: triggerId },
			{ id: runId, agentId, triggerMessageId: triggerId },
		].map((run): Step => ({ at: before, body: { kind: "run.queued", run } }));
		const state = fold(
			[...queued, ...steps].map(({ at, body }, index) => ({
				deliveryId,
				seq: index + 1,
				at,
				...body,
			})),
		);
		const run = state.runs.get(asker);
		assert.ok(run);
		return runsReadBy(state, run).map(({ id }) => id);
	}

	const begun = startedAt(before);
	for (const [seen, steps] of Object.entries({
		"started earlier": [begun, askerStarts],
		"started at the same instant": [startedAt(noon), askerStarts],
		"ended later": [begun, askerStarts, endedAt(after)],
		"waiting for its machine": [begun, waiting, askerStarts],
		recovering: [begun, recovering, askerStarts],
	})) {
		assert.deepEqual(read(other.id, steps), [runId], seen);
	}
	for (const [unseen, steps] of Object.entries({
		"still queued": [askerStarts],
		"started later": [askerStarts, startedAt(after)],
		"ended at the same instant": [begun, endedAt(noon), askerStarts],
		"waiting, but never ran": [waiting, askerStarts],
		"recovering, but never ran": [recovering, askerStarts],
		"the asker has not started": [begun],
	})) {
		assert.deepEqual(read(other.id, steps), [], unseen);
	}
	assert.deepEqual(read(agent.id, [begun, askerStarts]), [], "its own agent");
});

test("a resumed run says how long it was away and keeps its first start time", () => {
	function resumed(interruptedMs: number, reran: boolean, hadStarted = true) {
		return fold(
			timeline([
				{ kind: "member.joined", member: agent },
				{
					kind: "run.queued",
					run: { id: runId, agentId: agent.id, triggerMessageId: triggerId },
				},
				hadStarted
					? { kind: "run.started", runId }
					: { kind: "run.recovering", runId },
				{ kind: "run.recovering", runId },
				{ kind: "run.resumed", runId, interruptedMs, reran },
			]),
		).runs.get(runId);
	}
	function noteOf(interruptedMs: number, reran: boolean) {
		const step = resumed(interruptedMs, reran)?.steps.at(-1);
		assert.ok(step?.kind === "note");
		return step.text;
	}
	function at(second: number) {
		return new Date(Date.UTC(2026, 10, 24, 0, 0, second)).toISOString();
	}
	assert.match(noteOf(12_400, false), /(?<!\d)12 秒.*已恢复/);
	assert.match(noteOf(12_400, true), /(?<!\d)12 秒.*从头重新运行/);
	assert.match(noteOf(20, false), /(?<!\d)1 秒/);
	assert.deepEqual(resumed(1000, false)?.status, {
		kind: "running",
		startedAt: at(2),
		resumedAt: at(4),
	});
	assert.deepEqual(resumed(1000, false, false)?.status, {
		kind: "running",
		startedAt: at(4),
		resumedAt: at(4),
	});
});

test("news about a check or a workspace the room does not know adds nothing", () => {
	const state = fold(conversation);
	function next(body: EventBody, from = state) {
		return reduceRoom(from, {
			deliveryId,
			seq: from.lastSeq + 1,
			at: "2026-11-24T00:01:00.000Z",
			...body,
		});
	}
	const ran = next({
		kind: "check.ran",
		checkId: newId.check(),
		runId,
		outcome: { status: "passed", exitCode: 0, excerpt: "", durationMs: 1 },
	});
	assert.equal(ran.checks.size, 0);

	const workspaceId = newId.workspace();
	const update = {
		kind: "workspace.updated",
		workspaceId,
		memberId: agent.id,
		syncMode: "auto",
	} as const;
	assert.equal(next(update).workspaces.size, 0);
	const known = next({ ...update, backing: { kind: "remote-desk" } });
	assert.deepEqual(known.workspaces.get(workspaceId), {
		id: workspaceId,
		memberId: agent.id,
		backing: { kind: "remote-desk" },
		syncMode: "auto",
		remoteRevision: 0,
		lastSyncedAt: null,
		lastSyncError: null,
	});
	const failed = next({ ...update, lastSyncError: "磁盘已满" }, known);
	const unsynced = next({ ...update, lastSyncedAt: null }, failed);
	assert.equal(unsynced.workspaces.get(workspaceId)?.lastSyncError, "磁盘已满");
});

test("a failed workspace sync marks the agent's workspace, if it has one", () => {
	function finish(from: RoomState) {
		return reduceRoom(from, {
			deliveryId,
			seq: from.lastSeq + 1,
			at: "2026-11-24T00:01:00.000Z",
			kind: "run.finished",
			runId,
			outcome: {
				kind: "failed",
				failure: {
					reason: "agent",
					detail: `${workspaceSyncFailurePrefix}磁盘已满\n`,
				},
			},
		});
	}
	const running = fold(conversation.slice(0, 5));
	const without = finish(running);
	assert.equal(without.runs.get(runId)?.status.kind, "finished");
	assert.equal(without.workspaces.size, 0);

	const workspaceId = newId.workspace();
	const having = reduceRoom(running, {
		deliveryId,
		seq: running.lastSeq + 1,
		at: "2026-11-24T00:00:30.000Z",
		kind: "workspace.updated",
		workspaceId,
		memberId: agent.id,
		backing: { kind: "remote-desk" },
		syncMode: "auto",
	});
	assert.equal(
		finish(having).workspaces.get(workspaceId)?.lastSyncError,
		`${workspaceSyncFailurePrefix}磁盘已满`,
	);
});

test("edition lifecycle supports zero-file review, direct finalization, post-final chat, reopening, and versioned editions", () => {
	assert.equal(effectiveReviewStatus(emptyRoom), "working");
	assert.deepEqual(orderedEditions(emptyRoom), []);
	assert.equal(latestEdition(emptyRoom), undefined);

	const edition1Id = newId.edition();
	const edition2Id = newId.edition();
	const art1 = newId.artifact();
	const msgAfterFinal = newId.message();
	const lateRunId = newId.run();
	const lateReplyId = newId.message();

	const requested = fold(
		timeline([
			{ kind: "member.joined", member: owner },
			{ kind: "member.joined", member: agent },
			{
				kind: "delivery.review_requested",
				requestedBy: owner.id,
				summary: "Decision ready for signoff",
			},
		]),
	);
	assert.equal(requested.hasEditionLifecycle, true);
	assert.deepEqual(requested.deliveryReview, {
		kind: "review",
		sinceSeq: 3,
		requestedBy: owner.id,
	});
	assert.equal(effectiveReviewStatus(requested), "review");

	const directFinal = fold(
		timeline([
			{ kind: "member.joined", member: owner },
			{
				kind: "edition.finalized",
				edition: {
					id: edition1Id,
					number: 1,
					summary: "Agreed via chat",
					artifactIds: [],
					basedOnEditionId: null,
				},
				finalizedBy: owner.id,
				strategy: "manual",
			},
		]),
	);
	assert.equal(directFinal.hasEditionLifecycle, true);
	assert.deepEqual(directFinal.deliveryReview, {
		kind: "final",
		editionId: edition1Id,
	});
	assert.equal(effectiveReviewStatus(directFinal), "final");
	assert.equal(latestEdition(directFinal)?.id, edition1Id);
	assert.deepEqual(
		directFinal.items.filter((item) => item.kind === "edition"),
		[
			{
				kind: "edition",
				seq: 2,
				at: "2026-11-24T00:00:01.000Z",
				editionId: edition1Id,
			},
		],
	);

	const afterPostFinalChatter = fold(
		[
			{
				deliveryId,
				seq: 3,
				at: "2026-11-24T00:00:02.000Z",
				kind: "message.posted",
				message: {
					id: msgAfterFinal,
					authorId: owner.id,
					body: "Thanks everyone!",
					mentions: [],
				},
			},
			{
				deliveryId,
				seq: 4,
				at: "2026-11-24T00:00:03.000Z",
				kind: "context.patched",
				authorId: owner.id,
				patches: [{ op: "set", field: "summary", value: "Shipped Edition 1" }],
			},
			{
				deliveryId,
				seq: 5,
				at: "2026-11-24T00:00:04.000Z",
				kind: "run.queued",
				run: {
					id: lateRunId,
					agentId: agent.id,
					triggerMessageId: msgAfterFinal,
				},
			},
			{
				deliveryId,
				seq: 6,
				at: "2026-11-24T00:00:05.000Z",
				kind: "message.posted",
				message: {
					id: lateReplyId,
					authorId: agent.id,
					body: "Glad to help.",
					mentions: [],
				},
			},
			{
				deliveryId,
				seq: 7,
				at: "2026-11-24T00:00:06.000Z",
				kind: "run.finished",
				runId: lateRunId,
				outcome: { kind: "succeeded", replyMessageId: lateReplyId },
			},
			{
				deliveryId,
				seq: 8,
				at: "2026-11-24T00:00:07.000Z",
				kind: "delivery.review_requested",
				requestedBy: agent.id,
			},
		],
		directFinal,
	);
	assert.deepEqual(afterPostFinalChatter.deliveryReview, {
		kind: "final",
		editionId: edition1Id,
	});
	assert.equal(effectiveReviewStatus(afterPostFinalChatter), "final");

	const edition1Before = afterPostFinalChatter.editions.get(edition1Id);
	const afterNewArtifact = fold(
		[
			{
				deliveryId,
				seq: 9,
				at: "2026-11-24T00:00:08.000Z",
				kind: "artifact.published",
				artifact: {
					id: art1,
					lineageKey: "code/pr-418",
					name: "PR #418",
					version: 1,
					parentArtifactId: null,
					source: {
						kind: "code-ref",
						provider: "github",
						repo: "org/pupa",
						ref: "fix/lease",
						prNumber: 418,
					},
					createdBy: agent.id,
					runId: lateRunId,
					workspaceId: null,
				},
			},
		],
		afterPostFinalChatter,
	);
	assert.deepEqual(afterNewArtifact.deliveryReview, {
		kind: "review",
		sinceSeq: 9,
	});
	assert.equal(effectiveReviewStatus(afterNewArtifact), "review");
	assert.deepEqual(afterNewArtifact.editions.get(edition1Id), edition1Before);

	const reopened = fold(
		[
			{
				deliveryId,
				seq: 9,
				at: "2026-11-24T00:00:08.000Z",
				kind: "delivery.reopened",
				reopenedBy: owner.id,
				fromEditionId: edition1Id,
				reason: "Need follow-up patch",
			},
		],
		afterPostFinalChatter,
	);
	assert.deepEqual(reopened.deliveryReview, { kind: "review", sinceSeq: 9 });
	assert.equal(effectiveReviewStatus(reopened), "review");
	assert.deepEqual(reopened.items.at(-1), {
		kind: "reopened",
		seq: 9,
		at: "2026-11-24T00:00:08.000Z",
		reopenedBy: owner.id,
		fromEditionId: edition1Id,
		reason: "Need follow-up patch",
	});

	const edition2 = fold(
		[
			{
				deliveryId,
				seq: 10,
				at: "2026-11-24T00:00:09.000Z",
				kind: "edition.finalized",
				edition: {
					id: edition2Id,
					number: 2,
					summary: "Includes PR #418",
					artifactIds: [art1],
					basedOnEditionId: edition1Id,
				},
				finalizedBy: owner.id,
				strategy: "manual",
			},
		],
		afterNewArtifact,
	);
	assert.equal(effectiveReviewStatus(edition2), "final");
	assert.deepEqual(
		orderedEditions(edition2).map((edition) => [edition.number, edition.id]),
		[
			[1, edition1Id],
			[2, edition2Id],
		],
	);
	assert.equal(latestEdition(edition2)?.id, edition2Id);
});

test("legacy rooms without edition events preserve file-acceptance review status fallback", () => {
	const art1 = newId.artifact();
	const art2 = newId.artifact();
	const edition1Id = newId.edition();
	const sha = "a".repeat(64);

	const withV1 = fold(
		timeline([
			{ kind: "member.joined", member: owner },
			{
				kind: "artifact.published",
				artifact: {
					id: art1,
					lineageKey: "doc.md",
					name: "doc.md",
					version: 1,
					parentArtifactId: null,
					source: {
						kind: "file",
						mediaType: "text/markdown",
						bytes: 10,
						sha256: sha,
					},
					createdBy: owner.id,
					runId: null,
					workspaceId: null,
				},
			},
		]),
	);
	assert.equal(withV1.hasEditionLifecycle, false);
	assert.equal(effectiveReviewStatus(withV1), "review");

	const acceptedV1 = fold(
		[
			{
				deliveryId,
				seq: 3,
				at: "2026-11-24T00:00:02.000Z",
				kind: "artifact.accepted",
				artifactId: art1,
				lineageKey: "doc.md",
				acceptedBy: owner.id,
				strategy: "manual",
			},
		],
		withV1,
	);
	assert.equal(acceptedV1.hasEditionLifecycle, false);
	assert.equal(effectiveReviewStatus(acceptedV1), "final");

	const withV2 = fold(
		[
			{
				deliveryId,
				seq: 4,
				at: "2026-11-24T00:00:03.000Z",
				kind: "artifact.published",
				artifact: {
					id: art2,
					lineageKey: "doc.md",
					name: "doc.md",
					version: 2,
					parentArtifactId: art1,
					source: {
						kind: "file",
						mediaType: "text/markdown",
						bytes: 20,
						sha256: "b".repeat(64),
					},
					createdBy: owner.id,
					runId: null,
					workspaceId: null,
				},
			},
		],
		acceptedV1,
	);
	assert.equal(withV2.hasEditionLifecycle, false);
	assert.equal(effectiveReviewStatus(withV2), "review");

	const upgraded = fold(
		[
			{
				deliveryId,
				seq: 5,
				at: "2026-11-24T00:00:04.000Z",
				kind: "edition.finalized",
				edition: {
					id: edition1Id,
					number: 1,
					summary: "Stamped Edition 1",
					artifactIds: [art2],
					basedOnEditionId: null,
				},
				finalizedBy: owner.id,
				strategy: "manual",
			},
		],
		withV2,
	);
	assert.equal(upgraded.hasEditionLifecycle, true);
	assert.equal(effectiveReviewStatus(upgraded), "final");
});

test("editionContributors derives strictly factual attribution across all versions up to upToSeq", () => {
	const reviewer = {
		id: newId.member(),
		kind: "human",
		handle: Handle.parse("bo"),
		displayName: "Bo",
		userId: newId.user(),
		role: "member",
	} as const;
	const msg1 = newId.message();
	const msg2 = newId.message();
	const reply1 = newId.message();
	const msg3 = newId.message();
	const reply2 = newId.message();
	const run1 = newId.run();
	const failedRun = newId.run();
	const run2 = newId.run();
	const artV1 = newId.artifact();
	const artV2 = newId.artifact();
	const artV3 = newId.artifact();
	const edition1Id = newId.edition();
	const edition2Id = newId.edition();

	const state = fold(
		timeline([
			{ kind: "member.joined", member: owner },
			{ kind: "member.joined", member: reviewer },
			{ kind: "member.joined", member: agent },
			{
				kind: "message.posted",
				message: {
					id: msg1,
					authorId: owner.id,
					body: "Start draft",
					mentions: [],
				},
			},
			{
				kind: "message.posted",
				message: {
					id: msg2,
					authorId: reviewer.id,
					body: "@claude check edge cases",
					mentions: [agent.id],
				},
			},
			{
				kind: "run.queued",
				run: { id: run1, agentId: agent.id, triggerMessageId: msg2 },
			},
			{ kind: "run.started", runId: run1 },
			{
				kind: "message.posted",
				message: {
					id: reply1,
					authorId: agent.id,
					body: "Drafted v2",
					mentions: [],
				},
			},
			{
				kind: "run.finished",
				runId: run1,
				outcome: { kind: "succeeded", replyMessageId: reply1 },
			},
			{
				kind: "run.queued",
				run: { id: failedRun, agentId: agent.id, triggerMessageId: msg2 },
			},
			{
				kind: "run.finished",
				runId: failedRun,
				outcome: { kind: "failed", failure: { reason: "no-reply" } },
			},
			{
				kind: "artifact.published",
				artifact: {
					id: artV1,
					lineageKey: "decision/timeout",
					name: "Timeout policy",
					version: 1,
					parentArtifactId: null,
					source: { kind: "decision", statement: "Initial 15s timeout" },
					createdBy: owner.id,
					runId: null,
					workspaceId: null,
				},
			},
			{
				kind: "artifact.published",
				artifact: {
					id: artV2,
					lineageKey: "decision/timeout",
					name: "Timeout policy",
					version: 2,
					parentArtifactId: artV1,
					source: { kind: "decision", statement: "30s timeout with jitter" },
					createdBy: agent.id,
					runId: run1,
					workspaceId: null,
				},
			},
			{
				kind: "edition.finalized",
				edition: {
					id: edition1Id,
					number: 1,
					summary: "Edition 1",
					artifactIds: [artV2],
					basedOnEditionId: null,
				},
				finalizedBy: reviewer.id,
				strategy: "manual",
			},
			{
				kind: "delivery.reopened",
				reopenedBy: owner.id,
				fromEditionId: edition1Id,
			},
			{
				kind: "message.posted",
				message: {
					id: msg3,
					authorId: owner.id,
					body: "Add check",
					mentions: [agent.id],
				},
			},
			{
				kind: "run.queued",
				run: { id: run2, agentId: agent.id, triggerMessageId: msg3 },
			},
			{
				kind: "message.posted",
				message: {
					id: reply2,
					authorId: agent.id,
					body: "Tests passed",
					mentions: [],
				},
			},
			{
				kind: "run.finished",
				runId: run2,
				outcome: { kind: "succeeded", replyMessageId: reply2 },
			},
			{
				kind: "artifact.published",
				artifact: {
					id: artV3,
					lineageKey: "check/tests",
					name: "pnpm test",
					version: 1,
					parentArtifactId: null,
					source: {
						kind: "check",
						command: "pnpm test",
						status: "passed",
						summary: "all green",
					},
					createdBy: reviewer.id,
					runId: null,
					workspaceId: null,
				},
			},
		]),
	);

	const ed1 = state.editions.get(edition1Id);
	assert.ok(ed1);
	assert.deepEqual(editionContributors(state, ed1.seq), {
		ownerId: owner.id,
		discussedBy: [
			{ memberId: owner.id, count: 1 },
			{ memberId: reviewer.id, count: 1 },
			{ memberId: agent.id, count: 1 },
		],
		authoredBy: [
			{ memberId: owner.id, count: 1 },
			{ memberId: agent.id, count: 1 },
		],
		agentRunBy: [{ memberId: agent.id, count: 1 }],
		finalizedBy: reviewer.id,
	});

	const draft = editionContributors(state);
	assert.deepEqual(draft, editionContributors(state, state.lastSeq));
	assert.equal(draft.finalizedBy, null);
	assert.deepEqual(draft.agentRunBy, [{ memberId: agent.id, count: 2 }]);
	assert.deepEqual(draft.authoredBy, [
		{ memberId: owner.id, count: 1 },
		{ memberId: agent.id, count: 1 },
		{ memberId: reviewer.id, count: 1 },
	]);
	assert.deepEqual(draft.discussedBy, [
		{ memberId: owner.id, count: 2 },
		{ memberId: agent.id, count: 2 },
		{ memberId: reviewer.id, count: 1 },
	]);

	const withEd2 = fold(
		[
			{
				deliveryId,
				seq: state.lastSeq + 1,
				at: "2026-11-24T00:00:30.000Z",
				kind: "edition.finalized",
				edition: {
					id: edition2Id,
					number: 2,
					summary: "Edition 2",
					artifactIds: [artV2, artV3],
					basedOnEditionId: edition1Id,
				},
				finalizedBy: owner.id,
				strategy: "manual",
			},
		],
		state,
	);
	assert.equal(
		editionContributors(withEd2, undefined, reviewer.id).ownerId,
		reviewer.id,
	);
	assert.equal(editionContributors(withEd2).finalizedBy, owner.id);
	assert.equal(editionContributors(withEd2, ed1.seq).finalizedBy, reviewer.id);
});

test("an edition credits an agent run only once its reply is in", () => {
	const late = newId.run();
	const replyId = newId.message();
	const events = timeline([
		{ kind: "member.joined", member: agent },
		{
			kind: "member.joined",
			member: {
				...owner,
				id: newId.member(),
				userId: newId.user(),
				handle: Handle.parse("bo"),
				role: "member",
			},
		},
		{ kind: "member.joined", member: owner },
		{
			kind: "run.queued",
			run: { id: runId, agentId: agent.id, triggerMessageId: triggerId },
		},
		{ kind: "run.started", runId },
		{
			kind: "message.posted",
			message: { id: replyId, authorId: agent.id, body: "Done", mentions: [] },
		},
		{
			kind: "run.finished",
			runId,
			outcome: { kind: "succeeded", replyMessageId: replyId },
		},
		{
			kind: "run.queued",
			run: { id: late, agentId: agent.id, triggerMessageId: triggerId },
		},
		{
			kind: "run.finished",
			runId: late,
			// Its reply is not in the timeline, so only the queue time counts.
			outcome: { kind: "succeeded", replyMessageId: newId.message() },
		},
	]);
	const state = fold(events);
	const queuedAt = 4;
	const repliedAt = 6;
	const lateQueuedAt = 8;
	function runsCredited(upToSeq: number) {
		return editionContributors(state, upToSeq).agentRunBy[0]?.count ?? 0;
	}
	assert.equal(runsCredited(queuedAt), 0);
	assert.equal(runsCredited(repliedAt), 1);
	assert.equal(runsCredited(lateQueuedAt - 1), 1);
	assert.equal(runsCredited(lateQueuedAt), 2);

	assert.equal(editionContributors(state).ownerId, owner.id);
	assert.equal(editionContributors(fold(events.slice(0, 2))).ownerId, null);
});
