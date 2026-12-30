import assert from "node:assert/strict";
import { test } from "node:test";
import { coalesce } from "./coalesce.ts";

function openWork() {
	const runs: Array<PromiseWithResolvers<number>> = [];
	const { run, settled } = coalesce(() => {
		const next = Promise.withResolvers<number>();
		runs.push(next);
		return next.promise;
	});
	return { runs, run, settled };
}

test("everyone who asks while the work runs shares the one run after it", async () => {
	const { runs, run } = openWork();
	const first = run();
	const later = [run(), run(), run()];
	assert.equal(runs.length, 1);
	runs[0]?.resolve(1);
	assert.equal(await first, 1);
	await new Promise(setImmediate);
	assert.equal(runs.length, 2);
	const last = run();
	runs[1]?.resolve(2);
	assert.deepEqual(await Promise.all(later), [2, 2, 2]);
	await new Promise(setImmediate);
	runs[2]?.resolve(3);
	assert.equal(await last, 3);
	assert.equal(runs.length, 3);
});

test("a run that fails fails only for those who waited for it", async () => {
	const { runs, run, settled } = openWork();
	const first = run();
	const second = run();
	const isSettled = settled();
	runs[0]?.reject(new Error("The database is gone."));
	await assert.rejects(first, /The database is gone/);
	await new Promise(setImmediate);
	runs[1]?.resolve(2);
	assert.equal(await second, 2);
	await isSettled;
});
