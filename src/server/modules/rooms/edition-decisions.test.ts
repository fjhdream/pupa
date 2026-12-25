import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type AgentMember,
	type EventBody,
	Handle,
	type HumanMember,
} from "../../../../packages/contract/src/events.ts";
import { newId } from "../../../../packages/contract/src/ids.ts";
import { defaultClaudePermissions } from "../../../../packages/contract/src/permissions.ts";
import {
	effectiveReviewStatus,
	emptyRoom,
	latestArtifactSeq,
	latestArtifacts,
	latestEdition,
	type RoomState,
	reduceRoom,
} from "../../../../packages/contract/src/room.ts";
import { ArtifactName } from "../../../../packages/contract/src/workspaces.ts";
import { finishRun } from "./decisions.ts";
import { readDeliverableReply } from "./deliverable-reply.ts";
import {
	acceptArtifact,
	finalizeEdition,
	registerDeliverable,
	reopenDelivery,
	requestDeliveryReview,
} from "./edition-decisions.ts";

const deliveryId = newId.delivery();

const ana: HumanMember = {
	id: newId.member(),
	kind: "human",
	userId: newId.user(),
	handle: Handle.parse("ana"),
	displayName: "Ana",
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

function applyEvents(
	initial: RoomState,
	bodies: readonly EventBody[],
): RoomState {
	return bodies.reduce(
		(state, body) =>
			reduceRoom(state, {
				deliveryId,
				seq: state.lastSeq + 1,
				at: new Date(
					Date.UTC(2026, 11, 16, 10, 0, state.lastSeq + 1),
				).toISOString(),
				...body,
			}),
		initial,
	);
}

function baseRoom(): RoomState {
	return applyEvents(emptyRoom, [
		{ kind: "member.joined", member: ana },
		{ kind: "member.joined", member: claude },
	]);
}

test("readDeliverableReply parses terminal pupa-deliverable fences and ignores nested, trailing-prose, or invalid blocks", () => {
	const validPayload = {
		deliverables: [
			{
				lineageKey: "code/pr-418",
				name: "PR #418",
				source: {
					kind: "code-ref",
					provider: "github",
					repo: "org/pupa",
					ref: "fix/lease-epoch",
					commitSha: "8f3a1c2",
					prNumber: 418,
					url: "https://github.com/org/pupa/pull/418",
					diffStat: { files: 11, additions: 342, deletions: 89 },
				},
				summary: "补齐租约校验",
			},
			{
				lineageKey: "check/test",
				name: "Unit tests",
				source: {
					kind: "check",
					command: "pnpm test:server",
					status: "passed",
					summary: "42/42 passed",
				},
			},
		],
		requestReview: true,
	};
	const reply = [
		"已提交 PR 并验证通过。",
		"```pupa-deliverable",
		JSON.stringify(validPayload),
		"```",
	].join("\n");
	const parsed = readDeliverableReply(reply);
	assert.equal(parsed.body, "已提交 PR 并验证通过。");
	assert.equal(parsed.directive?.deliverables.length, 2);
	assert.equal(parsed.directive?.requestReview, true);

	const nested4 = [
		"示例：",
		"````",
		"```pupa-deliverable",
		JSON.stringify(validPayload),
		"```",
		"````",
	].join("\n");
	assert.deepEqual(readDeliverableReply(nested4), {
		body: nested4,
		directive: null,
	});

	const nestedTilde = [
		"~~~",
		"```pupa-deliverable",
		JSON.stringify(validPayload),
		"```",
		"~~~",
	].join("\n");
	assert.deepEqual(readDeliverableReply(nestedTilde), {
		body: nestedTilde,
		directive: null,
	});

	const followedByProse = [
		"```pupa-deliverable",
		JSON.stringify(validPayload),
		"```",
		"这只是格式示例。",
	].join("\n");
	assert.deepEqual(readDeliverableReply(followedByProse), {
		body: followedByProse,
		directive: null,
	});

	const unsafeUrl = [
		"已完成。",
		"```pupa-deliverable",
		JSON.stringify({
			deliverables: [
				{
					lineageKey: "link/bad",
					name: "Bad",
					source: { kind: "link", url: "javascript:alert(1)" },
				},
			],
		}),
		"```",
	].join("\n");
	assert.deepEqual(readDeliverableReply(unsafeUrl), {
		body: unsafeUrl,
		directive: null,
	});

	const malformedJson = "已完成。\n```pupa-deliverable\n{bad json\n```";
	assert.deepEqual(readDeliverableReply(malformedJson), {
		body: malformedJson,
		directive: null,
	});
});

test("finishRun extracts pupa-deliverable alone and alongside pupa-context and pupa-sync in any order", () => {
	const run = { id: newId.run(), agentId: claude.id };
	const deliverableJson = JSON.stringify({
		deliverables: [
			{
				lineageKey: "code/pr-1",
				name: "PR #1",
				source: {
					kind: "code-ref",
					provider: "github",
					repo: "org/pupa",
					ref: "feat/editions",
				},
			},
			{
				lineageKey: "code/pr-1",
				name: "PR #1",
				source: {
					kind: "code-ref",
					provider: "github",
					repo: "org/pupa",
					ref: "feat/editions",
					commitSha: "abcdef1",
				},
			},
		],
		requestReview: true,
	});
	const contextJson = JSON.stringify({
		patches: [{ op: "set", field: "focus", value: "核对定稿" }],
	});
	const syncJson = JSON.stringify({ publishOutbox: true });

	const orders = [
		[
			"已提交。",
			"```pupa-sync",
			syncJson,
			"```",
			"```pupa-context",
			contextJson,
			"```",
			"```pupa-deliverable",
			deliverableJson,
			"```",
		].join("\n"),
		[
			"已提交。",
			"```pupa-deliverable",
			deliverableJson,
			"```",
			"```pupa-context",
			contextJson,
			"```",
			"```pupa-sync",
			syncJson,
			"```",
		].join("\n"),
		[
			"已提交。",
			"```pupa-context",
			contextJson,
			"```",
			"```pupa-deliverable",
			deliverableJson,
			"```",
		].join("\n"),
	];

	for (const reply of orders) {
		const state = baseRoom();
		const events = finishRun(state, run, { kind: "replied", reply });
		const posted = events.find((event) => event.kind === "message.posted");
		assert.ok(posted?.kind === "message.posted");
		assert.equal(posted.message.body, "已提交。");
		const published = events.filter(
			(event) => event.kind === "artifact.published",
		);
		assert.equal(published.length, 2);
		assert.equal(published[0]?.artifact.version, 1);
		assert.equal(published[0]?.artifact.parentArtifactId, null);
		assert.equal(published[1]?.artifact.version, 2);
		assert.equal(
			published[1]?.artifact.parentArtifactId,
			published[0]?.artifact.id,
		);
		assert.equal(
			events.some((event) => event.kind === "context.patched"),
			true,
		);
		assert.equal(
			events.some((event) => event.kind === "delivery.review_requested"),
			true,
		);
		assert.equal(events.at(-1)?.kind, "run.finished");
	}

	const fenceOnly = [
		"```pupa-deliverable",
		JSON.stringify({
			deliverables: [
				{
					lineageKey: "decision/timeout",
					name: "SSE timeout decision",
					source: {
						kind: "decision",
						statement: "Keep heartbeat at 15s.",
					},
				},
			],
		}),
		"```",
	].join("\n");
	const fenceOnlyEvents = finishRun(baseRoom(), run, {
		kind: "replied",
		reply: fenceOnly,
	});
	const fenceOnlyMsg = fenceOnlyEvents.find(
		(event) => event.kind === "message.posted",
	);
	assert.ok(fenceOnlyMsg?.kind === "message.posted");
	assert.equal(fenceOnlyMsg.message.body, "我登记了本次交付物。");
	assert.equal(fenceOnlyEvents.at(-1)?.kind, "run.finished");

	const finalizedRoom = applyEvents(baseRoom(), [
		{
			kind: "edition.finalized",
			edition: {
				id: newId.edition(),
				number: 1,
				summary: "Done",
				artifactIds: [],
				basedOnEditionId: null,
			},
			finalizedBy: ana.id,
			strategy: "manual",
		},
	]);
	const bareReviewEvents = finishRun(finalizedRoom, run, {
		kind: "replied",
		reply: '补充说明。\n```pupa-deliverable\n{"requestReview":true}\n```',
	});
	assert.equal(
		bareReviewEvents.some(
			(event) => event.kind === "delivery.review_requested",
		),
		false,
	);
});

test("registerDeliverable, requestDeliveryReview, finalizeEdition, and reopenDelivery enforce CAS, lineage, and policies", () => {
	let state = baseRoom();
	assert.equal(effectiveReviewStatus(state), "working");

	const cleared = requestDeliveryReview(state, ana, { summary: "" });
	assert.ok(cleared.ok);
	assert.deepEqual(cleared.events, [
		{ kind: "delivery.review_requested", requestedBy: ana.id, summary: "" },
	]);
	const reviewReq = requestDeliveryReview(state, ana, {
		summary: "请核对讨论结论",
	});
	assert.equal(reviewReq.ok, true);
	if (!reviewReq.ok) {
		assert.fail("expected review request ok");
	}
	state = applyEvents(state, reviewReq.events);
	assert.equal(effectiveReviewStatus(state), "review");

	const agentFinalize = finalizeEdition(state, claude, {
		summary: "Agent attempt",
		artifactIds: [],
		expectedEditionNumber: 0,
	});
	assert.deepEqual(agentFinalize, {
		ok: false,
		rejection: { kind: "acceptance_forbidden", policy: "human-only" },
	});

	const ed1Decision = finalizeEdition(state, ana, {
		summary: "第一版零文件结论定稿",
		artifactIds: [],
		expectedEditionNumber: 0,
		expectedLatestArtifactIds: [],
	});
	assert.equal(ed1Decision.ok, true);
	if (!ed1Decision.ok) {
		assert.fail("expected edition 1 ok");
	}
	assert.equal(ed1Decision.edition.number, 1);
	assert.equal(ed1Decision.edition.basedOnEditionId, null);
	state = applyEvents(state, ed1Decision.events);
	assert.equal(effectiveReviewStatus(state), "final");

	assert.deepEqual(requestDeliveryReview(state, ana, {}), {
		ok: false,
		rejection: { kind: "already_final" },
	});
	assert.deepEqual(
		finalizeEdition(state, ana, {
			summary: "Duplicate",
			artifactIds: [],
			expectedEditionNumber: 1,
		}),
		{ ok: false, rejection: { kind: "already_final" } },
	);
	assert.deepEqual(
		finalizeEdition(state, ana, {
			summary: "Stale",
			artifactIds: [],
			expectedEditionNumber: 0,
		}),
		{ ok: false, rejection: { kind: "stale_edition" } },
	);

	const v1 = registerDeliverable(state, ana, {
		lineageKey: ArtifactName.parse("link/staging"),
		name: ArtifactName.parse("Staging v1"),
		source: {
			kind: "link",
			url: "https://staging.example.com/v1",
			category: "deploy",
		},
	});
	assert.equal(v1.artifact.version, 1);
	assert.equal(v1.artifact.parentArtifactId, null);
	state = applyEvents(state, v1.events);
	assert.equal(effectiveReviewStatus(state), "review");

	const v2 = registerDeliverable(state, ana, {
		lineageKey: ArtifactName.parse("link/staging"),
		name: ArtifactName.parse("Staging v2"),
		source: {
			kind: "link",
			url: "https://staging.example.com/v2",
			category: "deploy",
		},
	});
	assert.equal(v2.artifact.version, 2);
	assert.equal(v2.artifact.parentArtifactId, v1.artifact.id);
	state = applyEvents(state, v2.events);

	assert.deepEqual(
		finalizeEdition(state, ana, {
			summary: "Stale artifacts",
			artifactIds: [v2.artifact.id],
			expectedEditionNumber: 1,
			expectedLatestArtifactIds: [v1.artifact.id],
		}),
		{ ok: false, rejection: { kind: "stale_edition" } },
	);
	const badArtifact = finalizeEdition(state, ana, {
		summary: "Missing artifact",
		artifactIds: [newId.artifact()],
		expectedEditionNumber: 1,
	});
	assert.equal(badArtifact.ok, false);
	if (!badArtifact.ok) {
		assert.equal(badArtifact.rejection.kind, "invalid_edition_artifacts");
	}
	const dupLineage = finalizeEdition(state, ana, {
		summary: "Duplicate lineage",
		artifactIds: [v1.artifact.id, v2.artifact.id],
		expectedEditionNumber: 1,
	});
	assert.equal(dupLineage.ok, false);
	if (!dupLineage.ok) {
		assert.equal(dupLineage.rejection.kind, "invalid_edition_artifacts");
	}

	const ed2Decision = finalizeEdition(state, ana, {
		summary: "第二版带预发地址定稿",
		artifactIds: [v2.artifact.id],
		expectedEditionNumber: 1,
		expectedLatestArtifactIds: latestArtifacts(state).map((item) => item.id),
	});
	assert.equal(ed2Decision.ok, true);
	if (!ed2Decision.ok) {
		assert.fail("expected edition 2 ok");
	}
	assert.equal(ed2Decision.edition.number, 2);
	assert.equal(ed2Decision.edition.basedOnEditionId, ed1Decision.edition.id);
	state = applyEvents(state, ed2Decision.events);
	assert.equal(latestEdition(state)?.number, 2);

	assert.deepEqual(
		reopenDelivery(state, claude, { fromEditionId: ed2Decision.edition.id }),
		{
			ok: false,
			rejection: { kind: "acceptance_forbidden", policy: "human-only" },
		},
	);
	assert.deepEqual(
		reopenDelivery(state, ana, { fromEditionId: ed1Decision.edition.id }),
		{ ok: false, rejection: { kind: "stale_edition" } },
	);
	const reopened = reopenDelivery(state, ana, {
		fromEditionId: ed2Decision.edition.id,
		reason: "需要补充压测回执",
	});
	assert.equal(reopened.ok, true);
	if (!reopened.ok) {
		assert.fail("expected reopen ok");
	}
	state = applyEvents(state, reopened.events);
	assert.equal(effectiveReviewStatus(state), "review");
});

test("acceptArtifact checks the latest version and allows explicit approval of an older one", () => {
	const room = baseRoom();
	const published = registerDeliverable(room, ana, {
		name: ArtifactName.parse("spec.md"),
		source: { kind: "decision", statement: "初稿" },
	});
	const state = applyEvents(room, published.events);
	const artifactId = published.id;
	const first = state.artifacts.get(artifactId);
	assert.ok(first);
	const second = newId.artifact();
	const revised = applyEvents(state, [
		{
			kind: "artifact.published",
			artifact: {
				...first,
				id: second,
				version: 2,
				parentArtifactId: artifactId,
			},
		},
	]);
	assert.deepEqual(
		acceptArtifact(revised, ana, artifactId, {
			expectedAcceptedArtifactId: null,
			expectedLatestArtifactId: artifactId,
		}),
		{ ok: false, rejection: { kind: "stale_acceptance" } },
	);
	assert.ok(
		acceptArtifact(revised, ana, artifactId, {
			expectedAcceptedArtifactId: null,
			expectedLatestArtifactId: second,
		}).ok,
	);
});

test("finalizeEdition validates edition and acceptance CAS atomically before emitting artifact.accepted", () => {
	let state = applyEvents(emptyRoom, [{ kind: "member.joined", member: ana }]);

	const v1 = registerDeliverable(state, ana, {
		lineageKey: ArtifactName.parse("spec.md"),
		name: ArtifactName.parse("spec.md"),
		source: { kind: "decision", statement: "初稿" },
	});
	state = applyEvents(state, v1.events);
	state = applyEvents(state, [
		{
			kind: "artifact.accepted",
			artifactId: v1.artifact.id,
			lineageKey: v1.artifact.lineageKey,
			acceptedBy: ana.id,
			strategy: "manual",
		},
	]);

	const retained = finalizeEdition(state, ana, {
		summary: "沿用既有采纳记录",
		artifactIds: [v1.artifact.id],
		expectedEditionNumber: 0,
		acceptArtifacts: [
			{
				artifactId: v1.artifact.id,
				expectedAcceptedArtifactId: v1.artifact.id,
			},
		],
	});
	assert.ok(retained.ok);
	assert.deepEqual(
		retained.events.map((event) => event.kind),
		["edition.finalized"],
	);

	const v2 = registerDeliverable(state, ana, {
		lineageKey: ArtifactName.parse("spec.md"),
		name: ArtifactName.parse("spec.md"),
		source: { kind: "decision", statement: "二稿" },
	});
	state = applyEvents(state, v2.events);

	const v3 = registerDeliverable(state, ana, {
		lineageKey: ArtifactName.parse("spec.md"),
		name: ArtifactName.parse("spec.md"),
		source: { kind: "decision", statement: "三稿" },
	});
	state = applyEvents(state, v3.events);

	assert.deepEqual(
		finalizeEdition(state, ana, {
			summary: "过期的二稿定稿",
			artifactIds: [v2.artifact.id],
			expectedEditionNumber: 0,
			expectedLatestArtifactIds: [v2.artifact.id],
			acceptArtifacts: [
				{
					artifactId: v2.artifact.id,
					expectedAcceptedArtifactId: v1.artifact.id,
				},
			],
		}),
		{ ok: false, rejection: { kind: "stale_edition" } },
	);
	assert.equal(
		state.acceptedArtifacts.get(v1.artifact.lineageKey)?.artifactId,
		v1.artifact.id,
	);

	assert.deepEqual(
		finalizeEdition(state, ana, {
			summary: "过期的采纳期望",
			artifactIds: [v3.artifact.id],
			expectedEditionNumber: 0,
			expectedLatestArtifactIds: [v3.artifact.id],
			acceptArtifacts: [
				{
					artifactId: v3.artifact.id,
					expectedAcceptedArtifactId: v2.artifact.id,
				},
			],
		}),
		{ ok: false, rejection: { kind: "stale_acceptance" } },
	);

	const notIncluded = finalizeEdition(state, ana, {
		summary: "未包含的采纳目标",
		artifactIds: [v3.artifact.id],
		expectedEditionNumber: 0,
		expectedLatestArtifactIds: [v3.artifact.id],
		acceptArtifacts: [
			{
				artifactId: v2.artifact.id,
				expectedAcceptedArtifactId: v1.artifact.id,
			},
		],
	});
	assert.equal(notIncluded.ok, false);
	if (!notIncluded.ok) {
		assert.equal(notIncluded.rejection.kind, "invalid_edition_artifacts");
	}

	const atomicOk = finalizeEdition(state, ana, {
		summary: "原子采纳并定稿三稿",
		artifactIds: [v3.artifact.id],
		expectedEditionNumber: 0,
		expectedLatestArtifactIds: [v3.artifact.id],
		acceptArtifacts: [
			{
				artifactId: v3.artifact.id,
				expectedAcceptedArtifactId: v1.artifact.id,
			},
		],
	});
	assert.equal(atomicOk.ok, true);
	if (!atomicOk.ok) {
		assert.fail("expected atomic accept + finalize ok");
	}
	assert.deepEqual(
		atomicOk.events.map((event) => event.kind),
		["artifact.accepted", "edition.finalized"],
	);
	state = applyEvents(state, atomicOk.events);
	assert.equal(
		state.acceptedArtifacts.get(v1.artifact.lineageKey)?.artifactId,
		v3.artifact.id,
	);
	assert.equal(latestEdition(state)?.number, 1);
});

test("finalizeEdition guards deliveries with >128 lineages via expectedLatestArtifactSeq", () => {
	let state = applyEvents(emptyRoom, [{ kind: "member.joined", member: ana }]);
	const ids = [];
	for (let i = 1; i <= 130; i += 1) {
		const item = registerDeliverable(state, ana, {
			lineageKey: ArtifactName.parse(`decision/item-${i}`),
			name: ArtifactName.parse(`Item ${i}`),
			source: { kind: "decision", statement: `结论 ${i}` },
		});
		ids.push(item.artifact.id);
		state = applyEvents(state, item.events);
	}
	assert.equal(latestArtifacts(state).length, 130);
	const watermark = latestArtifactSeq(state);
	assert.ok(watermark >= 130);

	const extra = registerDeliverable(state, ana, {
		lineageKey: ArtifactName.parse("decision/item-131"),
		name: ArtifactName.parse("Item 131"),
		source: { kind: "decision", statement: "结论 131" },
	});
	const updated = applyEvents(state, extra.events);
	assert.deepEqual(
		finalizeEdition(updated, ana, {
			summary: "过期水印",
			artifactIds: ids.slice(0, 10),
			expectedEditionNumber: 0,
			expectedLatestArtifactSeq: watermark,
		}),
		{ ok: false, rejection: { kind: "stale_edition" } },
	);

	const finalized = finalizeEdition(updated, ana, {
		summary: "超过 128 项交付物仍可定稿",
		artifactIds: ids.slice(0, 10),
		expectedEditionNumber: 0,
		expectedLatestArtifactSeq: latestArtifactSeq(updated),
	});
	assert.equal(finalized.ok, true);
	if (!finalized.ok) {
		assert.fail("expected finalizeEdition ok for >128 lineages");
	}
	assert.equal(finalized.edition.number, 1);
	assert.equal(finalized.edition.artifactIds.length, 10);
});
