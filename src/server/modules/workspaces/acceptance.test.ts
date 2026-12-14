import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
	emptyRoom,
	reduceRoom,
} from "../../../../packages/contract/src/room.ts";
import {
	contractHeader,
	contractVersion,
} from "../../../../packages/contract/src/version.ts";
import {
	AcceptedArtifactResponse,
	paths,
	UploadedArtifact,
} from "../../../../packages/contract/src/web-api.ts";
import {
	artifactNameHeader,
	artifactSummaryHeader,
	Sha256,
} from "../../../../packages/contract/src/workspaces.ts";
import {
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
