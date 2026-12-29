import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@pupa/contract/ids.ts";
import {
	type EditionAction,
	failureOf,
	type Submission,
} from "./edition-submission.ts";

const file = newId.artifact();
const other = newId.artifact();

function failed(action: EditionAction): Submission {
	return { kind: "failed", action, error: { kind: "network" } };
}

test("a failure belongs to the sheet its request came from", () => {
	const accept = failed({ kind: "accept", artifactId: file, latestId: other });
	assert.equal(failureOf(accept, file), accept);
	assert.equal(failureOf(accept, other), null);
	assert.equal(failureOf(accept, "edition"), null);

	const review = failed({ kind: "review" });
	assert.equal(failureOf(review, "edition"), review);
	assert.equal(failureOf(review, file), null);
});

test("a failed sign-off shows in the edition, also when it began from a file", () => {
	const fromEdition = failed({ kind: "finalize" });
	assert.equal(failureOf(fromEdition, "edition"), fromEdition);
	assert.equal(failureOf(fromEdition, file), null);
	const fromFile = failed({ kind: "finalize", artifactId: file });
	assert.equal(failureOf(fromFile, "edition"), fromFile);
	assert.equal(failureOf(fromFile, file), fromFile);
});

test("a request under way has no failure to show", () => {
	const action: EditionAction = { kind: "finalize", artifactId: file };
	assert.equal(failureOf({ kind: "pending", action }, file), null);
	assert.equal(failureOf({ kind: "idle" }, "edition"), null);
});
