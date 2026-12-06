// Fetch: node scripts/ci-metrics.ts <output-dir> <run-id>...
// Recalculate saved evidence: node scripts/ci-metrics.ts <output-dir>
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const Timestamp = z.iso.datetime().nullable();
const Step = z.object({
	name: z.string(),
	started_at: Timestamp,
	completed_at: Timestamp,
	conclusion: z.string().nullable(),
});
const Jobs = z.object({
	jobs: z.array(
		Step.extend({ labels: z.array(z.string()), steps: z.array(Step) }),
	),
});
const Run = z.object({
	id: z.number(),
	head_sha: z.string(),
	event: z.string(),
	status: z.literal("completed"),
	conclusion: z.string(),
	run_attempt: z.number().int().positive(),
	created_at: z.iso.datetime(),
	run_started_at: z.iso.datetime(),
});
const seconds = (start: string | null, end: string | null) => {
	if (start === null || end === null) return 0;
	const value = (Date.parse(end) - Date.parse(start)) / 1000;
	if (value < 0) throw new Error("A CI interval ends before it starts.");
	return value;
};
const checkStep = (step: z.infer<typeof Step>) =>
	/^(Run pnpm (?!install\b)|Check\b|Typecheck\b|Test\b)/i.test(step.name);

export const measureRun = (runJson: unknown, jobsJson: unknown) => {
	const run = Run.parse(runJson);
	const rawJobs = Jobs.parse(jobsJson).jobs;
	const jobs = rawJobs.map((job) => {
		const checks = job.steps.filter(checkStep);
		const executed = checks.filter((step) => step.conclusion !== "skipped");
		const first = executed.at(0);
		const last = executed.at(-1);
		return {
			name: job.name,
			os:
				job.labels.find((label) => /^(ubuntu|macos|windows)/.test(label)) ??
				"unknown",
			conclusion: job.conclusion,
			totalSeconds: seconds(job.started_at, job.completed_at),
			setupSeconds: first ? seconds(job.started_at, first.started_at) : null,
			checkSeconds:
				first && last ? seconds(first.started_at, last.completed_at) : null,
			teardownSeconds: last
				? seconds(last.completed_at, job.completed_at)
				: null,
			checks: checks.map((step) => ({
				name: step.name,
				conclusion: step.conclusion,
			})),
		};
	});
	const scope = rawJobs.find((job) => job.name === "scope");
	const done = rawJobs.find((job) => job.name === "done");
	const critical = rawJobs
		.filter(
			(job) => job.name !== "scope" && job.name !== "done" && job.completed_at,
		)
		.sort((a, b) =>
			(b.completed_at ?? "").localeCompare(a.completed_at ?? ""),
		)[0];
	const pipelineSeconds = done?.completed_at
		? seconds(run.created_at, done.completed_at)
		: null;
	const attemptSeconds = done?.completed_at
		? seconds(run.run_started_at, done.completed_at)
		: null;
	const elapsedSeconds =
		run.run_attempt === 1 ? pipelineSeconds : attemptSeconds;
	const queueAndSchedulingSeconds =
		done && critical && elapsedSeconds !== null
			? elapsedSeconds -
				[scope, critical, done].reduce(
					(sum, job) =>
						sum + (job ? seconds(job.started_at, job.completed_at) : 0),
					0,
				)
			: null;
	const runnerSecondsByOS: Record<string, number> = {};
	for (const job of jobs)
		runnerSecondsByOS[job.os] =
			(runnerSecondsByOS[job.os] ?? 0) + job.totalSeconds;
	return {
		runId: run.id,
		attempt: run.run_attempt,
		sha: run.head_sha,
		event: run.event,
		conclusion: run.conclusion,
		pipelineSeconds,
		attemptSeconds,
		queueAndSchedulingSeconds,
		criticalJob: critical?.name ?? null,
		runnerSecondsByOS,
		jobs,
	};
};

type RunSample = ReturnType<typeof measureRun>;
// Nearest rank. With fewer than 20 samples, P95 is the maximum, not a stable tail estimate.
export const distribution = (values: number[]) => {
	const sorted = [...values].sort((a, b) => a - b);
	const rank = (q: number) => sorted[Math.ceil(sorted.length * q) - 1] ?? null;
	return {
		count: sorted.length,
		p50: rank(0.5),
		p95: rank(0.95),
		min: sorted.at(0) ?? null,
		max: sorted.at(-1) ?? null,
	};
};

export const summarize = (samples: RunSample[]) => {
	const groups = Map.groupBy(samples, (sample) =>
		JSON.stringify([sample.sha, sample.event]),
	);
	return [...groups.values()].map((runs) => {
		const successful = runs.filter(
			(run) =>
				run.conclusion === "success" &&
				run.attempt === 1 &&
				run.pipelineSeconds !== null,
		);
		const successfulByChecks = Map.groupBy(successful, (run) =>
			JSON.stringify(
				run.jobs
					.filter((job) =>
						job.checks.some((check) => check.conclusion !== "skipped"),
					)
					.map((job) => job.name)
					.sort(),
			),
		);
		const failures = runs.filter(
			(run) => run.conclusion === "failure" || run.conclusion === "timed_out",
		);
		const successes = runs.filter((run) => run.conclusion === "success");
		const byOS: Record<string, ReturnType<typeof distribution>> = {};
		for (const os of new Set(
			runs.flatMap((run) => Object.keys(run.runnerSecondsByOS)),
		)) {
			byOS[os] = distribution(
				runs.map((run) => run.runnerSecondsByOS[os] ?? 0),
			);
		}
		return {
			sha: runs[0]?.sha,
			event: runs[0]?.event,
			runAttempts: runs.map((run) => `${run.runId}/${run.attempt}`),
			failureRate: failures.length / runs.length,
			conclusions: Object.fromEntries(
				[...Map.groupBy(runs, (run) => run.conclusion)].map(([key, values]) => [
					key,
					values.length,
				]),
			),
			candidateNondeterministicFailureRate:
				successes.length > 0 ? failures.length / runs.length : null,
			successfulInitialPipelineSecondsByChecks: [...successfulByChecks].map(
				([checkJobs, checkedRuns]) => ({
					checkJobs: JSON.parse(checkJobs) as string[],
					...distribution(
						checkedRuns.map((run) => run.pipelineSeconds as number),
					),
				}),
			),
			runnerSecondsByOS: byOS,
		};
	});
};

if (import.meta.main) {
	const [outputDir, ...ids] = process.argv.slice(2);
	if (!outputDir || ids.some((id) => !/^\d+$/.test(id)))
		throw new Error(
			"Usage: node scripts/ci-metrics.ts <output-dir> [run-id ...]",
		);
	mkdirSync(outputDir, { recursive: true });
	const write = (file: string, value: unknown) =>
		writeFileSync(join(outputDir, file), `${JSON.stringify(value, null, 2)}\n`);
	if (ids.length) {
		const repo = execFileSync(
			"gh",
			["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
			{ encoding: "utf8" },
		).trim();
		const api = (path: string) =>
			JSON.parse(
				execFileSync(
					"gh",
					["api", "--paginate", "--slurp", `repos/${repo}/${path}`],
					{ encoding: "utf8", maxBuffer: 20 * 1024 * 1024 },
				),
			);
		for (const id of new Set(ids)) {
			const latest = Run.parse(api(`actions/runs/${id}`)[0]);
			for (let attempt = 1; attempt <= latest.run_attempt; attempt++) {
				const run = api(`actions/runs/${id}/attempts/${attempt}`)[0];
				const jobs = {
					jobs: api(
						`actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`,
					).flatMap(
						(page: unknown) =>
							z.object({ jobs: z.array(z.unknown()) }).parse(page).jobs,
					),
				};
				measureRun(run, jobs);
				write(`run-${id}-${attempt}.json`, run);
				write(`jobs-${id}-${attempt}.json`, jobs);
			}
		}
	}
	const read = (file: string): unknown =>
		JSON.parse(readFileSync(join(outputDir, file), "utf8"));
	const samples = readdirSync(outputDir)
		.filter((file) => /^run-\d+-\d+\.json$/.test(file))
		.sort()
		.map((file) =>
			measureRun(read(file), read(file.replace(/^run-/, "jobs-"))),
		);
	const report = {
		notes: [
			"Pipeline seconds measure created_at to done.completed_at. Reruns are excluded from latency distributions.",
			"Check seconds include compilation, build, fixture setup, tests and teardown inside the check command.",
			"Queue/scheduling assumes Pupa's optional scope -> matrix -> done DAG. Initial attempts include creation-to-start queue; reruns start at run_started_at.",
			"Percentiles use nearest rank. With fewer than 20 samples, P95 is the maximum and is not a stable tail estimate.",
			"Runner seconds are raw job durations, including failures; they are not billed minutes or CPU time.",
			"Failure statistics count failure and timed_out across all attempts at the same SHA/event, even when setup prevents checks; cancellations remain separate conclusions. Successful latency is separated by executed check jobs. Inspect candidate nondeterministic failures for changed scope, flakes, infrastructure and external changes.",
			"Job execution does not prove equal test coverage. Compare test manifests and results separately.",
		],
		groups: summarize(samples),
		samples,
	};
	write("summary.json", report);
	process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}
