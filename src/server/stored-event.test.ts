import assert from "node:assert/strict";
import { test } from "node:test";
import {
	recordedVersions,
	webFixture,
} from "../../packages/contract/src/fixtures/read.ts";
import { readStoredEvent } from "./stored-event.ts";

test("every event any version ever recorded still reads from storage", () => {
	let read = 0;
	for (const version of recordedVersions("web")) {
		for (const event of webFixture(version).events) {
			const { deliveryId: _, seq: __, at: ___, ...stored } = event;
			assert.doesNotThrow(() => readStoredEvent(stored));
			read += 1;
		}
	}
	assert.ok(read > 0, "No recorded events were found.");
});
