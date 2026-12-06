import assert from "node:assert/strict";
import { test } from "node:test";
import { distribution, measureRun, summarize } from "./ci-metrics.ts";

const at = (second: number) =>
	new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const step = (
	name: string,
	start: number,
	end: number,
	conclusion = "success",
) => ({
	name,
	started_at: at(start),
	completed_at: at(end),
	conclusion,
});
const run = {
	id: 1,
	head_sha: "same-sha",
	event: "workflow_dispatch",
	status: "completed",
	conclusion: "success",
	run_attempt: 1,
	created_at: at(0),
	run_started_at: at(0),
};
const jobs = {
	jobs: [
		{ ...step("scope", 5, 15), labels: ["ubuntu-latest"], steps: [] },
		{
			...step("server", 20, 100),
			labels: ["ubuntu-latest"],
			steps: [
				step("Run pnpm install --frozen-lockfile", 21, 25),
				step("Run pnpm check:server", 30, 95),
			],
		},
		{
			...step("desktop", 21, 80),
			labels: ["macos-latest"],
			steps: [step("Run pnpm e2e", 31, 75)],
		},
		{
			...step("web", 20, 25),
			labels: ["ubuntu-latest"],
			steps: [step("Run pnpm check:web", 23, 23, "skipped")],
		},
		{ ...step("done", 105, 110), labels: ["ubuntu-latest"], steps: [] },
	],
};

test("CI timing includes queues, preserves skipped checks, and counts concurrent runner usage", () => {
	const sample = measureRun(run, jobs);
	assert.equal(sample.pipelineSeconds, 110);
	assert.equal(sample.criticalJob, "server");
	assert.equal(sample.queueAndSchedulingSeconds, 15);
	assert.equal(
		measureRun({ ...run, run_started_at: at(5) }, jobs)
			.queueAndSchedulingSeconds,
		15,
	);
	assert.deepEqual(sample.runnerSecondsByOS, {
		"ubuntu-latest": 100,
		"macos-latest": 59,
	});
	assert.deepEqual(
		sample.jobs.find((job) => job.name === "server"),
		{
			name: "server",
			os: "ubuntu-latest",
			conclusion: "success",
			totalSeconds: 80,
			setupSeconds: 10,
			checkSeconds: 65,
			teardownSeconds: 5,
			checks: [{ name: "Run pnpm check:server", conclusion: "success" }],
		},
	);
	assert.equal(
		sample.jobs.find((job) => job.name === "web")?.checkSeconds,
		null,
	);
	assert.equal(
		sample.jobs.find((job) => job.name === "web")?.checks[0]?.conclusion,
		"skipped",
	);
});

test("CI timing retains the boundary when matrix jobs have no scope prerequisite", () => {
	const matrixJobs = { jobs: jobs.jobs.filter((job) => job.name !== "scope") };
	const sample = measureRun(run, matrixJobs);
	assert.equal(sample.pipelineSeconds, 110);
	assert.equal(sample.criticalJob, "server");
	assert.equal(sample.queueAndSchedulingSeconds, 25);
	assert.deepEqual(sample.runnerSecondsByOS, {
		"ubuntu-latest": 90,
		"macos-latest": 59,
	});
	const retry = measureRun(
		{ ...run, run_attempt: 2, run_started_at: at(5) },
		matrixJobs,
	);
	assert.equal(retry.pipelineSeconds, 110);
	assert.equal(retry.attemptSeconds, 105);
	assert.equal(retry.queueAndSchedulingSeconds, 20);
});

test("summaries do not count fast failures or delayed reruns as latency improvements", () => {
	const success = measureRun(run, jobs);
	const failed = {
		...success,
		runId: 2,
		conclusion: "failure",
		pipelineSeconds: 10,
	};
	const retry = { ...success, runId: 2, attempt: 2, pipelineSeconds: 5000 };
	const summary = summarize([success, failed, retry])[0];
	assert.deepEqual(summary?.successfulInitialPipelineSecondsByChecks, [
		{
			checkJobs: ["desktop", "server"],
			count: 1,
			p50: 110,
			p95: 110,
			min: 110,
			max: 110,
		},
	]);
	assert.equal(summary?.failureRate, 1 / 3);
	assert.equal(summary?.candidateNondeterministicFailureRate, 1 / 3);
	assert.equal(
		summarize([failed])[0]?.candidateNondeterministicFailureRate,
		null,
	);
	assert.equal(
		summarize([success, { ...success, event: "pull_request" }]).length,
		2,
	);
	const timedOut = { ...success, runId: 3, conclusion: "timed_out" };
	const timedOutSummary = summarize([success, failed, timedOut])[0];
	assert.equal(timedOutSummary?.failureRate, 2 / 3);
	assert.equal(timedOutSummary?.candidateNondeterministicFailureRate, 2 / 3);
	const cancelled = { ...success, runId: 4, conclusion: "cancelled" };
	assert.deepEqual(summarize([success, cancelled])[0]?.conclusions, {
		success: 1,
		cancelled: 1,
	});
});

test("nearest-rank percentiles retain the sample count and reject invalid intervals", () => {
	assert.deepEqual(distribution([50, 10, 40, 20, 30]), {
		count: 5,
		p50: 30,
		p95: 50,
		min: 10,
		max: 50,
	});
	assert.equal(distribution([]).p50, null);
	assert.throws(
		() => measureRun(run, { jobs: [{ ...jobs.jobs[0], completed_at: at(1) }] }),
		/ends before/,
	);
	assert.throws(() => measureRun({ ...run, status: "in_progress" }, jobs));
});

test("setup failures stay in their cohort while affected-scope latency stays separate", () => {
	const success = measureRun(run, jobs);
	const failedJobs = structuredClone(jobs);
	const server = failedJobs.jobs.find((job) => job.name === "server");
	assert.ok(server);
	server.conclusion = "failure";
	server.steps[0] = step(
		"Run pnpm install --frozen-lockfile",
		21,
		25,
		"failure",
	);
	server.steps[1] = step("Run pnpm check:server", 25, 25, "skipped");
	const failed = measureRun(
		{ ...run, id: 2, conclusion: "failure" },
		failedJobs,
	);
	const summaries = summarize([success, failed]);
	assert.equal(summaries.length, 1);
	assert.equal(summaries[0]?.failureRate, 1 / 2);
	assert.equal(summaries[0]?.candidateNondeterministicFailureRate, 1 / 2);
	assert.deepEqual(summaries[0]?.conclusions, { success: 1, failure: 1 });
	assert.equal(
		summaries[0]?.successfulInitialPipelineSecondsByChecks[0]?.count,
		1,
	);

	server.conclusion = "success";
	server.steps[0] = step(
		"Run pnpm install --frozen-lockfile",
		21,
		21,
		"skipped",
	);
	const scoped = measureRun({ ...run, id: 3 }, failedJobs);
	const latencyGroups = summarize([success, failed, scoped])[0]
		?.successfulInitialPipelineSecondsByChecks;
	assert.deepEqual(
		latencyGroups?.map((group) => group.checkJobs),
		[["desktop", "server"], ["desktop"]],
	);
	assert.deepEqual(
		latencyGroups?.map((group) => group.count),
		[1, 1],
	);
});
