import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "../../packages/contract/src/ids.ts";
import { createLogger } from "../runtime/log.ts";
import { eventually } from "../server/testing.ts";
import { createMachineDiagnostics } from "./diagnostics.ts";
import {
	createJobTable,
	createWorkspaceLock,
	type TrackedJob,
} from "./job-table.ts";

function setUp({ maxJobs = 8, graceMs = 60_000 } = {}) {
	const lines: string[] = [];
	const stopping = new AbortController();
	const table = createJobTable({
		maxJobs,
		graceMs,
		signal: stopping.signal,
		log: createLogger((line) => lines.push(line)),
		diagnostics: createMachineDiagnostics(),
		dropConnection: () => lines.push("dropped"),
	});
	/** Starts a job that ends when the test says so. */
	function startJob() {
		const runId = newId.run();
		const jobs: TrackedJob[] = [];
		const ended = Promise.withResolvers<void>();
		table.start({ runId, epoch: 3 }, (job) => {
			jobs.push(job);
			return ended.promise;
		});
		return { runId, jobs, end: ended.resolve };
	}
	return { table, lines, stopping, startJob };
}

test("work that throws is logged, and its place is free again", async () => {
	const { table, lines } = setUp({ maxJobs: 1 });
	const run = { runId: newId.run() };
	const syncId = newId.workspaceSync();
	let freed = 0;
	table.onSlotFreed(() => {
		freed += 1;
	});
	table.start(run, async () => {
		throw new Error("the job broke");
	});
	table.startSync(syncId, async () => {
		throw new Error("the sync broke");
	});
	assert.equal(table.freeSlots(), 0);
	await table.drain();

	assert.equal(freed, 1);
	assert.equal(table.freeSlots(), 1);
	assert.deepEqual(table.report(), []);
	assert.equal(lines.length, 2);
	assert.match(lines[0] ?? "", /machine\.work_failed.*the job broke/);
	assert.match(lines[1] ?? "", /machine\.work_failed.*the sync broke/);

	let again = 0;
	table.start(run, async () => {
		again += 1;
	});
	table.startSync(syncId, async () => {
		again += 1;
	});
	await table.drain();
	assert.equal(again, 2);
});

test("a job told to stop leaves the report, one with a result stays in it", async () => {
	const { table, stopping, startJob } = setUp();
	const stopped = startJob();
	const finished = startJob();
	await eventually(() => finished.jobs.length === 1, "both jobs started");
	assert.deepEqual(table.report(), [
		{ runId: stopped.runId, epoch: 3, phase: "alive" },
		{ runId: finished.runId, epoch: 3, phase: "alive" },
	]);

	table.abort(stopped.runId);
	assert.equal(stopped.jobs[0]?.signal.aborted, true);
	assert.equal(stopped.jobs[0]?.finish(), false);
	assert.equal(finished.jobs[0]?.finish(), true);
	table.abort(finished.runId);
	assert.equal(finished.jobs[0]?.signal.aborted, false);
	assert.deepEqual(table.report(), [
		{ runId: finished.runId, epoch: 3, phase: "exited" },
	]);

	stopping.abort();
	assert.equal(finished.jobs[0]?.signal.aborted, true);
	stopped.end();
	finished.end();
	await table.drain();
	assert.deepEqual(table.report(), []);
});

test("the local grace stops the jobs at work, unless the connection is back", async () => {
	const { table, lines, startJob } = setUp({ graceMs: 50 });
	const working = startJob();
	const finished = startJob();
	await eventually(() => finished.jobs.length === 1, "both jobs started");
	finished.jobs[0]?.finish();

	table.disconnected();
	table.connected();
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(working.jobs[0]?.signal.aborted, false);

	table.disconnected();
	await eventually(() => lines.length > 0, "the grace elapsed");
	assert.equal(working.jobs[0]?.signal.aborted, true);
	assert.equal(finished.jobs[0]?.signal.aborted, false);
	assert.equal(lines[0], "dropped");
	assert.match(lines[1] ?? "", /machine\.grace_elapsed/);
	working.end();
	finished.end();
	await table.drain();
});

test("work in one workspace takes turns, also after work that failed", async () => {
	const withWorkspaceLock = createWorkspaceLock();
	const order: string[] = [];
	const gate = Promise.withResolvers<void>();
	const first = withWorkspaceLock("a", async () => {
		await gate.promise;
		order.push("first");
		throw new Error("the first broke");
	});
	const second = withWorkspaceLock("a", async () => order.push("second"));
	await withWorkspaceLock("b", async () => order.push("other workspace"));
	gate.resolve();
	await assert.rejects(first, /the first broke/);
	await second;
	assert.deepEqual(order, ["other workspace", "first", "second"]);
});
