import type { TimelineEvent } from "./events.ts";
import type { RunId } from "./ids.ts";
import { commandsAfterRun } from "./room-commands.ts";
import { startedAtOf, workspaceOfMember } from "./room-queries.ts";
import type { RoomState, Run } from "./room-types.ts";
import { workspaceSyncFailurePrefix } from "./workspaces.ts";

export type RunEvent = Extract<TimelineEvent, { kind: `run.${string}` }>;

type Runs = RoomState["runs"];

export function isRunEvent(event: TimelineEvent): event is RunEvent {
	return event.kind.startsWith("run.");
}

export function resumeNote(interruptedMs: number, reran: boolean): string {
	const seconds = Math.max(1, Math.round(interruptedMs / 1000));
	return reran
		? `连接中断 ${seconds} 秒，已从头重新运行。上次做过的修改可能会再做一遍。`
		: `连接中断 ${seconds} 秒，已恢复。`;
}

function withRun(runs: Runs, runId: RunId, change: (run: Run) => Run): Runs {
	const run = runs.get(runId);
	return run === undefined ? runs : new Map(runs).set(runId, change(run));
}

function withUnfinishedRun(
	runs: Runs,
	runId: RunId,
	change: (run: Run) => Run,
): Runs {
	return withRun(runs, runId, (run) =>
		run.status.kind === "finished" ? run : change(run),
	);
}

function finishRun(
	state: RoomState,
	event: Extract<RunEvent, { kind: "run.finished" }>,
): Partial<RoomState> {
	const run = state.runs.get(event.runId);
	if (run === undefined || run.status.kind === "finished") {
		return {};
	}
	const { outcome } = event;
	const workspace = workspaceOfMember(state, run.agentId);
	return {
		runs: new Map(state.runs).set(event.runId, {
			...run,
			...(event.unpushed === undefined ? {} : { unpushed: event.unpushed }),
			status: {
				kind: "finished",
				startedAt: startedAtOf(run.status),
				finishedAt: event.at,
				outcome,
			},
		}),
		commands: commandsAfterRun(state.commands, event.runId, outcome),
		...(workspace !== undefined &&
		outcome.kind === "failed" &&
		outcome.failure.reason === "agent" &&
		outcome.failure.detail.startsWith(workspaceSyncFailurePrefix)
			? {
					workspaces: new Map(state.workspaces).set(workspace.id, {
						...workspace,
						lastSyncError: outcome.failure.detail.trim().slice(0, 400),
					}),
				}
			: {}),
	};
}

export function reduceRuns(
	state: RoomState,
	event: RunEvent,
): Partial<RoomState> {
	const { runs } = state;
	const { seq, at } = event;
	switch (event.kind) {
		case "run.queued":
			return {
				items: [...state.items, { kind: "run", seq, at, runId: event.run.id }],
				runs: new Map(runs).set(event.run.id, {
					...event.run,
					queuedAt: at,
					steps: [],
					nextBatch: 0,
					status: { kind: "queued" },
				}),
			};
		case "run.started":
			return {
				runs: withUnfinishedRun(runs, event.runId, (run) => ({
					...run,
					status: { kind: "running", startedAt: at },
				})),
			};
		case "run.waiting":
			return {
				runs: withUnfinishedRun(runs, event.runId, (run) => ({
					...run,
					status: {
						kind: "waiting",
						startedAt: startedAtOf(run.status),
						since: event.since,
						deadline: event.deadline,
					},
				})),
			};
		case "run.recovering":
			return {
				runs: withUnfinishedRun(runs, event.runId, (run) => ({
					...run,
					status: {
						kind: "recovering",
						startedAt: startedAtOf(run.status),
						since:
							run.status.kind === "waiting" || run.status.kind === "recovering"
								? run.status.since
								: at,
					},
				})),
			};
		case "run.resumed":
			return {
				runs: withUnfinishedRun(runs, event.runId, (run) => ({
					...run,
					steps: [
						...run.steps,
						{
							kind: "note",
							text: resumeNote(event.interruptedMs, event.reran),
						},
					],
					...(event.reran
						? {
								restartSteps: [...(run.restartSteps ?? []), run.steps.length],
							}
						: {}),
					nextBatch: event.reran ? 0 : run.nextBatch,
					status: {
						kind: "running",
						startedAt: startedAtOf(run.status) ?? at,
						resumedAt: at,
					},
				})),
			};
		case "run.progress":
			return {
				runs: withRun(runs, event.runId, (run) => ({
					...run,
					steps: [...run.steps, event.step],
					nextBatch:
						event.batch === undefined
							? run.nextBatch
							: Math.max(run.nextBatch, event.batch + 1),
					status:
						run.status.kind === "running"
							? { kind: "running", startedAt: run.status.startedAt }
							: run.status,
				})),
			};
		case "run.finished":
			return finishRun(state, event);
		default: {
			const _exhaustive: never = event;
			return _exhaustive;
		}
	}
}
