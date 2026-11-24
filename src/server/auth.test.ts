import assert from "node:assert/strict";
import { test } from "node:test";
import { BusyError, createThrottle } from "./auth.ts";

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

test("when every remembered email has a check in progress, a new email is refused", async () => {
	const throttle = createThrottle({
		firstDelayMs: 1,
		maxDelayMs: 1,
		maxKeys: 3,
	});
	const checking = Promise.withResolvers<boolean>();
	const inProgress = ["ana", "bo", "carol"].map((name) =>
		throttle.attempt(`${name}@example.com`, () => checking.promise),
	);

	await assert.rejects(
		throttle.attempt("dave@example.com", async () => true),
		BusyError,
	);
	assert.equal(throttle.size(), 3);
	checking.resolve(true);
	assert.deepEqual(await Promise.all(inProgress), [true, true, true]);
	assert.equal(
		await throttle.attempt("dave@example.com", async () => true),
		true,
	);
	assert.ok(throttle.size() <= 3);
});
