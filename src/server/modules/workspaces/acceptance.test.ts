import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
	effectiveReviewStatus,
	emptyRoom,
	latestEdition,
	reduceRoom,
} from "../../../../packages/contract/src/room.ts";
import {
	contractHeader,
	contractVersion,
} from "../../../../packages/contract/src/version.ts";
import {
	AcceptedArtifactResponse,
	DeliveryList,
	EditionResponse,
	paths,
	ReopenDeliveryResponse,
	ReviewRequestedResponse,
	UploadedArtifact,
} from "../../../../packages/contract/src/web-api.ts";
import {
	artifactNameHeader,
	artifactSummaryHeader,
	Sha256,
} from "../../../../packages/contract/src/workspaces.ts";
import {
	addAgent,
	createDelivery,
	expectError,
	json,
	readEvents,
	setUpAdmin,
	startPupa,
} from "../../testing.ts";

test("web artifact upload, versioning, download, and acceptance flow", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, {
		title: "Quarterly Deck",
	});

	const v1Bytes = Buffer.from("slide-deck-v1", "utf8");
	const upload1 = await pupa.app.request(paths.uploadArtifact(delivery.id), {
		method: "POST",
		headers: {
			cookie: ana.client.cookie ?? "",
			[contractHeader]: contractVersion.web,
			"content-type": "application/pdf",
			[artifactNameHeader]: encodeURIComponent("decks/q4-review.pdf"),
			[artifactSummaryHeader]: encodeURIComponent("First draft"),
		},
		body: v1Bytes,
	});
	assert.equal(upload1.status, 201);
	const { artifact: a1 } = UploadedArtifact.parse(await json(upload1));
	assert.equal(a1.name, "decks/q4-review.pdf");
	assert.equal(a1.version, 1);
	assert.equal(a1.parentArtifactId, null);
	if (a1.source.kind !== "file") assert.fail("expected file artifact");
	assert.equal(a1.source.bytes, v1Bytes.byteLength);
	assert.equal(
		a1.source.sha256,
		Sha256.parse(createHash("sha256").update(v1Bytes).digest("hex")),
	);
	assert.equal(a1.summary, "First draft");

	const v2Bytes = Buffer.from("slide-deck-v2-final", "utf8");
	const upload2 = await pupa.app.request(paths.uploadArtifact(delivery.id), {
		method: "POST",
		headers: {
			cookie: ana.client.cookie ?? "",
			[contractHeader]: contractVersion.web,
			"content-type": "application/pdf",
			[artifactNameHeader]: encodeURIComponent("decks/q4-review.pdf"),
		},
		body: v2Bytes,
	});
	assert.equal(upload2.status, 201);
	const { artifact: a2 } = UploadedArtifact.parse(await json(upload2));
	assert.equal(a2.version, 2);
	assert.equal(a2.parentArtifactId, a1.id);

	const download = await ana.client.get(
		paths.downloadArtifact(delivery.id, a2.id),
	);
	assert.equal(download.status, 200);
	assert.equal(download.headers.get("content-type"), "application/pdf");
	assert.equal(download.headers.get("x-content-type-options"), "nosniff");
	assert.equal(download.headers.get("cache-control"), "private");
	assert.match(
		download.headers.get("content-disposition") ?? "",
		/attachment; filename="q4-review\.pdf"/,
	);
	assert.deepEqual(Buffer.from(await download.arrayBuffer()), v2Bytes);

	const first = paths.acceptArtifact(delivery.id, a1.id);
	assert.equal(
		(await ana.client.post(first, { expectedAcceptedArtifactId: null })).status,
		200,
	);
	const acceptRes = await ana.client.post(
		paths.acceptArtifact(delivery.id, a2.id),
		{ expectedAcceptedArtifactId: a1.id, note: "Approved for board meeting" },
	);
	assert.equal(acceptRes.status, 200);
	assert.deepEqual(AcceptedArtifactResponse.parse(await json(acceptRes)), {
		artifactId: a2.id,
		lineageKey: "decks/q4-review.pdf",
		strategy: "manual",
	});

	// Both snapshots predate v2's acceptance, as when the event stream lags.
	for (const expectedAcceptedArtifactId of [null, a1.id]) {
		await expectError(
			await ana.client.post(first, { expectedAcceptedArtifactId }),
			409,
			"stale_acceptance",
		);
	}
	const events = await readEvents(ana.client, delivery.id, (list) =>
		list.some(
			(event) =>
				event.kind === "artifact.accepted" && event.artifactId === a2.id,
		),
	);
	const state = events.reduce(reduceRoom, emptyRoom);
	assert.equal(state.artifacts.size, 2);
	assert.equal(state.acceptedArtifacts.get(a2.lineageKey)?.artifactId, a2.id);
	assert.equal(
		state.acceptedArtifacts.get(a2.lineageKey)?.note,
		"Approved for board meeting",
	);
	// Older clients omit the precondition.
	assert.equal((await ana.client.post(first, {})).status, 200);
});

test("zero-file review request, multi-form deliverables, edition CAS, reopen, and agent pupa-deliverable flow", async (t) => {
	const pupa = await startPupa({
		runner: async () => ({
			reply: [
				"已完成修复并跑通测试。",
				"```pupa-deliverable",
				JSON.stringify({
					deliverables: [
						{
							lineageKey: "check/server-tests",
							name: "Server tests",
							source: {
								kind: "check",
								command: "pnpm test:server",
								status: "passed",
								summary: "All checks green",
							},
						},
					],
					requestReview: true,
				}),
				"```",
			].join("\n"),
		}),
	});
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, {
		title: "Release 3.1",
	});

	async function listed() {
		const res = await ana.client.get(paths.deliveries);
		assert.equal(res.status, 200);
		return DeliveryList.parse(await json(res)).deliveries.find(
			(item) => item.id === delivery.id,
		);
	}

	assert.equal((await listed())?.reviewStatus, "working");

	const reqReview = await ana.client.post(paths.requestReview(delivery.id), {
		summary: "零文件先发起确认",
	});
	assert.equal(reqReview.status, 200);
	assert.deepEqual(ReviewRequestedResponse.parse(await json(reqReview)), {
		status: "review",
	});
	assert.equal((await listed())?.reviewStatus, "review");

	const ed1Res = await ana.client.post(paths.finalizeEdition(delivery.id), {
		summary: "第 1 版零文件定稿",
		artifactIds: [],
		expectedEditionNumber: 0,
		expectedLatestArtifactIds: [],
	});
	assert.equal(ed1Res.status, 201);
	const { edition: ed1 } = EditionResponse.parse(await json(ed1Res));
	assert.equal(ed1.number, 1);
	assert.equal(ed1.basedOnEditionId, null);
	assert.equal((await listed())?.reviewStatus, "final");
	assert.equal((await listed())?.latestEditionNumber, 1);

	await expectError(
		await ana.client.post(paths.finalizeEdition(delivery.id), {
			summary: "Concurrent stale attempt",
			artifactIds: [],
			expectedEditionNumber: 0,
		}),
		409,
		"stale_edition",
	);

	assert.equal(
		(
			await ana.client.post(paths.messages(delivery.id), {
				body: "第 1 版已确认，谢谢大家。",
			})
		).status,
		201,
	);
	assert.equal((await listed())?.reviewStatus, "final");

	await expectError(
		await ana.client.post(paths.createDeliverable(delivery.id), {
			name: "Bad Link",
			source: { kind: "link", url: "javascript:alert(1)" },
		}),
		400,
		"invalid_request",
	);

	const prV1Res = await ana.client.post(paths.createDeliverable(delivery.id), {
		lineageKey: "code/pr-418",
		name: "PR #418",
		source: {
			kind: "code-ref",
			provider: "github",
			repo: "org/pupa",
			ref: "fix/lease-epoch",
			prNumber: 418,
			url: "https://github.com/org/pupa/pull/418",
		},
	});
	assert.equal(prV1Res.status, 201);
	const { artifact: prV1 } = UploadedArtifact.parse(await json(prV1Res));
	assert.equal(prV1.version, 1);
	assert.equal((await listed())?.reviewStatus, "review");
	assert.equal((await listed())?.latestEditionNumber, 1);

	assert.equal(
		(await ana.client.get(paths.downloadArtifact(delivery.id, prV1.id))).status,
		404,
	);

	const prV2Res = await ana.client.post(paths.createDeliverable(delivery.id), {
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
		},
		summary: "补齐测试",
	});
	assert.equal(prV2Res.status, 201);
	const { artifact: prV2 } = UploadedArtifact.parse(await json(prV2Res));
	assert.equal(prV2.version, 2);
	assert.equal(prV2.parentArtifactId, prV1.id);

	await expectError(
		await ana.client.post(paths.finalizeEdition(delivery.id), {
			summary: "Stale artifacts",
			artifactIds: [prV1.id],
			expectedEditionNumber: 1,
			expectedLatestArtifactIds: [prV1.id],
		}),
		409,
		"stale_edition",
	);

	const ed2Res = await ana.client.post(paths.finalizeEdition(delivery.id), {
		summary: "第 2 版包含 PR #418",
		artifactIds: [prV2.id],
		expectedEditionNumber: 1,
		expectedLatestArtifactIds: [prV2.id],
	});
	assert.equal(ed2Res.status, 201);
	const { edition: ed2 } = EditionResponse.parse(await json(ed2Res));
	assert.equal(ed2.number, 2);
	assert.equal(ed2.basedOnEditionId, ed1.id);
	assert.equal((await listed())?.reviewStatus, "final");
	assert.equal((await listed())?.latestEditionNumber, 2);

	await expectError(
		await ana.client.post(paths.reopenDelivery(delivery.id), {
			fromEditionId: ed1.id,
		}),
		409,
		"stale_edition",
	);
	const reopenRes = await ana.client.post(paths.reopenDelivery(delivery.id), {
		fromEditionId: ed2.id,
		reason: "补充自动化测试回执",
	});
	assert.equal(reopenRes.status, 200);
	assert.deepEqual(ReopenDeliveryResponse.parse(await json(reopenRes)), {
		status: "review",
	});
	assert.equal((await listed())?.reviewStatus, "review");

	await addAgent(ana.client, delivery.id, "claude");
	assert.equal(
		(
			await ana.client.post(paths.messages(delivery.id), {
				body: "@claude 跑一下服务端测试并登记回执",
			})
		).status,
		201,
	);
	const events = await readEvents(ana.client, delivery.id, (list) =>
		list.some((event) => event.kind === "run.finished"),
	);
	const state = events.reduce(reduceRoom, emptyRoom);
	assert.equal(effectiveReviewStatus(state), "review");
	assert.equal(latestEdition(state)?.id, ed2.id);
	const checkArtifact = [...state.artifacts.values()].find(
		(item) => item.lineageKey === "check/server-tests",
	);
	assert.ok(checkArtifact !== undefined);
	assert.equal(checkArtifact.source.kind, "check");
	const replyMsg = events.find(
		(event) =>
			event.kind === "message.posted" &&
			event.message.body === "已完成修复并跑通测试。",
	);
	assert.ok(replyMsg !== undefined);
});

test("finalizeEdition atomically rejects stale latest artifacts without committing artifact.accepted", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client, {
		title: "原子采纳定稿测试",
	});

	async function upload(body: string) {
		const res = await pupa.app.request(paths.uploadArtifact(delivery.id), {
			method: "POST",
			headers: {
				cookie: ana.client.cookie ?? "",
				[contractHeader]: contractVersion.web,
				[artifactNameHeader]: "spec.md",
				"content-type": "text/markdown",
			},
			body,
		});
		assert.equal(res.status, 201);
		return UploadedArtifact.parse(await json(res)).artifact;
	}

	const v1 = await upload("# v1\n");
	assert.equal(
		(await ana.client.post(paths.acceptArtifact(delivery.id, v1.id), {}))
			.status,
		200,
	);
	const v2 = await upload("# v2\n");
	const v3 = await upload("# v3\n");

	await expectError(
		await ana.client.post(paths.finalizeEdition(delivery.id), {
			summary: "过期的 v2 采纳定稿",
			artifactIds: [v2.id],
			expectedEditionNumber: 0,
			expectedLatestArtifactIds: [v2.id],
			acceptArtifacts: [
				{ artifactId: v2.id, expectedAcceptedArtifactId: v1.id },
			],
		}),
		409,
		"stale_edition",
	);

	const staleEvents = await readEvents(ana.client, delivery.id, (list) =>
		list.some(
			(event) =>
				event.kind === "artifact.published" && event.artifact.id === v3.id,
		),
	);
	const staleState = staleEvents.reduce(reduceRoom, emptyRoom);
	assert.equal(
		staleState.acceptedArtifacts.get(v1.lineageKey)?.artifactId,
		v1.id,
	);
	assert.equal(latestEdition(staleState), undefined);

	const okRes = await ana.client.post(paths.finalizeEdition(delivery.id), {
		summary: "v3 原子采纳并定稿",
		artifactIds: [v3.id],
		expectedEditionNumber: 0,
		expectedLatestArtifactIds: [v3.id],
		acceptArtifacts: [{ artifactId: v3.id, expectedAcceptedArtifactId: v1.id }],
	});
	assert.equal(okRes.status, 201);
	const finalEvents = await readEvents(ana.client, delivery.id, (list) =>
		list.some((event) => event.kind === "edition.finalized"),
	);
	const finalState = finalEvents.reduce(reduceRoom, emptyRoom);
	assert.equal(
		finalState.acceptedArtifacts.get(v1.lineageKey)?.artifactId,
		v3.id,
	);
	assert.equal(latestEdition(finalState)?.number, 1);
});
