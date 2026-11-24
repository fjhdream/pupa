import assert from "node:assert/strict";
import { test } from "node:test";
import { createThrottle } from "./auth.ts";

test("the sign-in throttle remembers a bounded number of emails", async () => {
	const throttle = createThrottle({
		firstDelayMs: 1,
		maxDelayMs: 1,
		maxKeys: 3,
	});

	for (let index = 0; index < 50; index += 1) {
		for (let failure = 0; failure < 6; failure += 1) {
			assert.equal(
				await throttle.attempt(
					`person-${index}@example.com`,
					async () => false,
				),
				false,
			);
		}
		assert.ok(throttle.size() <= 3, `${throttle.size()} emails remembered`);
	}
	assert.equal(
		await throttle.attempt("person-49@example.com", async () => true),
		true,
	);
});
