import type { AgentHost, RunFailure } from "@pupa/contract/events.ts";
import type { MemberId, MessageId, RunId } from "@pupa/contract/ids.ts";
import {
	emptyRoom,
	followUpRun,
	type Run,
	type RunStatus,
	runsReadBy,
	type TimelineItem,
} from "@pupa/contract/room.ts";
import { t } from "../../i18n.ts";
import { inSandbox } from "../../labels.ts";
import { unpushedLabel } from "./owner-asks.ts";
import { failedToolCount, pairSteps } from "./run-view.ts";

export type RunState =
	| "queued"
	| "running"
	| "waiting"
	| "recovering"
	| "resumed"
	| "succeeded"
	| "failed"
	| "cancelled";

const headlines = {
	get queued() {
		return t("排队中", "Queued");
	},
	get running() {
		return t("正在工作", "Working");
	},
	get waiting() {
		return t("等待连接", "Waiting for connection");
	},
	get recovering() {
		return t("正在恢复", "Recovering");
	},
	get resumed() {
		return t("已恢复", "Resumed");
	},
	get succeeded() {
		return t("完成", "Done");
	},
	get failed() {
		return t("运行失败", "Run failed");
	},
	get cancelled() {
		return t("已停止", "Stopped");
	},
} satisfies Record<RunState, string>;

export function headline(state: RunState, host?: AgentHost): string {
	return state === "waiting" && inSandbox(host)
		? t("正在唤醒", "Waking")
		: headlines[state];
}

export function stepCount(count: number) {
	return t(`${count} 步`, `${count} ${count === 1 ? "step" : "steps"}`);
}

export function failedStepCount(count: number) {
	return t(
		`${count} 步失败`,
		`${count} ${count === 1 ? "step" : "steps"} failed`,
	);
}

export type MessageItem = Extract<TimelineItem, { kind: "message" }>;

export type GroupedRun = {
	singleRecovery?: boolean;
	run: Run;
	reply: MessageItem | null;
};

export type FeedEntry =
	| Exclude<TimelineItem, { kind: "message" | "run" | "recovery" }>
	| (Extract<TimelineItem, { kind: "recovery" }> & {
			requests: Array<{
				run: Run;
				source: MessageItem | undefined;
				followUp: Run | undefined;
			}>;
	  })
	| (MessageItem & { continued: boolean })
	| { kind: "group"; messageId: MessageId; seq: number; runs: GroupedRun[] };

const groupWindowMs = 5 * 60_000;

export const latestStepCount = 3;

export const runState = (status: RunStatus): RunState => {
	if (status.kind === "finished") return status.outcome.kind;
	if (status.kind === "running" && status.resumedAt !== undefined) {
		return "resumed";
	}
	return status.kind;
};

export const groupIsActive = (runs: readonly Run[]): boolean =>
	runs.some((run) => run.status.kind !== "finished");

export function retryAttempt(runs: readonly Run[], run: Run): RunId | null {
	if (followUpRun(runs, run)) return null;
	return (
		runs.findLast(
			(other) =>
				other.agentId === run.agentId &&
				other.triggerMessageId === run.triggerMessageId,
		)?.id ?? run.id
	);
}

export const groupExpanded = (
	active: boolean,
	hasFailedSteps: boolean,
	override: boolean | null,
) => override ?? (active || hasFailedSteps);

export type RunConclusion =
	| { kind: "reply"; message: MessageItem }
	| { kind: "failure"; failure: RunFailure };

/** The text a person came for: the reply, or the failure that says what to do next. A stop has neither. */
export const runConclusion = (row: GroupedRun): RunConclusion | null => {
	if (row.reply !== null) return { kind: "reply", message: row.reply };
	if (
		row.run.status.kind === "finished" &&
		row.run.status.outcome.kind === "failed"
	) {
		return { kind: "failure", failure: row.run.status.outcome.failure };
	}
	return null;
};

/** A live group keeps each conclusion in its row. A settled group puts it above the summary. */
export const conclusionPlacement = (
	active: boolean,
): "in-row" | "before-summary" => (active ? "in-row" : "before-summary");

// The last queued result wins for a settled agent. If attempts overlap,
// a later completion must never hide work that is still active.
function currentAttempts(runs: readonly Run[]) {
	if (runs.length < 2) return runs;
	const current = new Map<MemberId, Run>();
	for (const run of runs) {
		const previous = current.get(run.agentId);
		if (!previous || previous.status.kind === "finished") {
			current.set(run.agentId, run);
		}
	}
	return [...current.values()];
}

const statePriority = [
	"running",
	"recovering",
	"waiting",
	"queued",
	"failed",
	"succeeded",
] as const;

export const groupAppearance = (
	runs: readonly Run[],
): { state: RunState; icon: RunState } => {
	const states = currentAttempts(runs).map(({ status }) =>
		status.kind === "finished" ? status.outcome.kind : status.kind,
	);
	const state =
		statePriority.find((value) => states.includes(value)) ?? "cancelled";
	return { state, icon: state };
};

// The title and accessible summary share counts without retaining paired views.
const counts = new WeakMap<Run["steps"], { total: number; failed: number }>();
const stepCounts = ({ steps, restartSteps }: Run) => {
	const cached = counts.get(steps);
	if (cached) return cached;
	const paired = pairSteps(steps, true, restartSteps);
	const result = { total: paired.length, failed: failedToolCount(paired) };
	counts.set(steps, result);
	return result;
};

const succeededStepCount = (runs: readonly Run[]): number =>
	runs.reduce((total, run) => {
		if (runState(run.status) !== "succeeded") return total;
		return total + stepCounts(run).total;
	}, 0);

const failedStepsIn = (runs: readonly Run[]): number =>
	runs.reduce((total, run) => {
		if (run.status.kind !== "finished") return total;
		return total + stepCounts(run).failed;
	}, 0);

export const groupHasFailedSteps = (runs: readonly Run[]): boolean =>
	failedStepsIn(runs) > 0;

export const groupSummary = (
	runs: readonly Run[],
	compact = false,
	hostOf: (agentId: MemberId) => AgentHost | undefined = () => undefined,
): string => {
	const current = currentAttempts(runs);
	const [only] = current;
	const unpushed = unpushedLabel(current.flatMap((run) => run.unpushed ?? []));
	const warnings = unpushed === null ? [] : [unpushed];
	if (only && current.length === 1 && runs.length > 1 && only === runs.at(-1)) {
		const said = headline(runState(only.status), hostOf(only.agentId));
		return [
			t(
				`1 个 Agent · 第 ${runs.length} 次${said}`,
				`1 agent · Attempt ${runs.length} · ${said}`,
			),
			...warnings,
		].join(" · ");
	}
	let live = 0;
	let queued = 0;
	let waiting = 0;
	let done = 0;
	let failed = 0;
	let cancelled = 0;
	for (const run of current) {
		const state = runState(run.status);
		switch (state) {
			case "running":
			case "resumed":
			case "recovering":
				live += 1;
				break;
			case "waiting":
				waiting += 1;
				break;
			case "queued":
				queued += 1;
				break;
			case "succeeded":
				done += 1;
				break;
			case "failed":
				failed += 1;
				break;
			case "cancelled":
				cancelled += 1;
				break;
			default: {
				const _exhaustive: never = state;
				return _exhaustive;
			}
		}
	}
	const single = compact && runs.length === 1 && done === 1;
	const bits = single
		? []
		: [
				t(
					`${current.length} 个 Agent`,
					`${current.length} ${current.length === 1 ? "agent" : "agents"}`,
				),
			];
	if (current.length < runs.length) {
		bits.push(t(`共 ${runs.length} 次运行`, `${runs.length} runs`));
	}
	if (live > 0) bits.push(t(`${live} 个还在进行`, `${live} in progress`));
	if (waiting > 0) {
		bits.push(t(`${waiting} 个等待连接`, `${waiting} waiting for connection`));
	}
	if (queued > 0) bits.push(t(`${queued} 个排队中`, `${queued} queued`));
	if (live === 0 && waiting === 0 && queued === 0 && done > 0) {
		bits.push(
			single
				? t("已完成", "Completed")
				: t(`${done} 完成`, `${done} completed`),
		);
		const steps = succeededStepCount(current);
		if (steps > 0) bits.push(stepCount(steps));
	}
	if (failed > 0) bits.push(t(`${failed} 失败`, `${failed} failed`));
	if (cancelled > 0) {
		bits.push(t(`${cancelled} 已停止`, `${cancelled} stopped`));
	}
	const stepsFailed = failedStepsIn(current);
	if (stepsFailed > 0 && failed === 0) bits.push(failedStepCount(stepsFailed));
	return [...bits, ...warnings].join(" · ");
};

export const stepsToShow = <T>(
	steps: readonly T[],
	state: RunState,
	expanded: boolean,
): readonly T[] => {
	if (
		state === "running" ||
		state === "waiting" ||
		state === "recovering" ||
		state === "resumed"
	) {
		return expanded ? steps : steps.slice(-latestStepCount);
	}
	return expanded ? steps : [];
};

export const moreStepsLabel = (expanded: boolean, count: number) =>
	expanded
		? t("只看最新几步", "Show latest steps")
		: t(
				`显示全部 ${count} 步`,
				`Show all ${count} ${count === 1 ? "step" : "steps"}`,
			);

export const stopLabel = (stopping: boolean) =>
	stopping ? t("正在停止…", "Stopping…") : t("停止", "Stop");

export type WatchLine = {
	runId: RunId;
	handle: string;
	reading: boolean;
};

export const watchLines = (
	runs: ReadonlyMap<RunId, Run>,
	asker: Run,
	handleOf: (agentId: MemberId) => string,
): WatchLine[] =>
	runsReadBy({ ...emptyRoom, runs }, asker).map((run) => ({
		runId: run.id,
		handle: handleOf(run.agentId),
		reading: run.status.kind !== "finished",
	}));

const clockPart = (run: Run) => {
	switch (run.status.kind) {
		case "queued":
			return `${run.id}\t${run.agentId}`;
		case "running":
			return `${run.id}\t${run.agentId}\t${run.status.startedAt}`;
		case "waiting":
		case "recovering":
			return `${run.id}\t${run.agentId}\t${run.status.since}`;
		case "finished":
			return `${run.id}\t${run.agentId}\t${run.status.startedAt ?? ""}\t${run.status.finishedAt}`;
		default: {
			const _exhaustive: never = run.status;
			return _exhaustive;
		}
	}
};

export const memberHandleKey = (
	members: readonly { id: string; handle: string }[],
): string =>
	members.map((member) => `${member.id}\t${member.handle}`).join("\n");

// Steps are not part of this key. A progress event keeps the previous index.
export const runClockKey = (runs: ReadonlyMap<RunId, Run>): string => {
	let key = "";
	for (const run of runs.values()) key += `${clockPart(run)}\n`;
	return key;
};

export const watchLinesByAsker = (
	runs: ReadonlyMap<RunId, Run>,
	handleOf: (agentId: MemberId) => string,
): ReadonlyMap<RunId, readonly WatchLine[]> => {
	const byAsker = new Map<RunId, readonly WatchLine[]>();
	for (const asker of runs.values()) {
		const lines = watchLines(runs, asker, handleOf);
		if (lines.length > 0) byAsker.set(asker.id, lines);
	}
	return byAsker;
};

export const watchCopy = (
	line: WatchLine,
): { label: string; title: string | null } =>
	line.reading
		? {
				label: t(`在看 @${line.handle}`, `Watching @${line.handle}`),
				title: t(
					`读取 @${line.handle} 进行中的步骤，不打断它`,
					`Read live steps without interrupting @${line.handle}`,
				),
			}
		: {
				label: t(
					`@${line.handle} 的这次运行已经结束，读到的是结束前记下的步骤。`,
					`@${line.handle} finished, showing recorded steps.`,
				),
				title: null,
			};

const replyOf = (
	run: Run,
	messages: ReadonlyMap<MessageId, MessageItem>,
): MessageItem | null => {
	if (
		run.status.kind !== "finished" ||
		run.status.outcome.kind !== "succeeded"
	) {
		return null;
	}
	return messages.get(run.status.outcome.replyMessageId) ?? null;
};

export const feedEntries = (
	items: readonly TimelineItem[],
	runs: ReadonlyMap<RunId, Run>,
): FeedEntry[] => {
	const runsByTrigger = new Map<MessageId, Run[]>();
	const messages = new Map<MessageId, MessageItem>();
	const singleRecoveries = new Set<RunId>();
	for (const item of items) {
		if (item.kind === "message") messages.set(item.message.id, item);
		if (
			item.kind === "recovery" &&
			item.runIds.length === 1 &&
			item.runIds[0]
		) {
			singleRecoveries.add(item.runIds[0]);
		}
		if (item.kind !== "run") continue;
		const run = runs.get(item.runId);
		if (run === undefined) continue;
		const list = runsByTrigger.get(run.triggerMessageId);
		if (list === undefined) runsByTrigger.set(run.triggerMessageId, [run]);
		else list.push(run);
	}

	const replyIds = new Set<MessageId>();
	const replyByRun = new Map<RunId, MessageItem>();
	for (const list of runsByTrigger.values()) {
		for (const run of list) {
			const reply = replyOf(run, messages);
			if (reply === null) continue;
			replyByRun.set(run.id, reply);
			replyIds.add(reply.message.id);
		}
	}

	const grouped = (messageId: MessageId): GroupedRun[] =>
		(runsByTrigger.get(messageId) ?? []).map((run) => ({
			run,
			reply: replyByRun.get(run.id) ?? null,
			singleRecovery: singleRecoveries.has(run.id),
		}));

	const entries: FeedEntry[] = [];
	const emitted = new Set<MessageId>();
	let previous: { authorId: MemberId; at: string } | null = null;

	const emitGroup = (messageId: MessageId, seq: number) => {
		const groupRuns = grouped(messageId);
		if (groupRuns.length === 0 || emitted.has(messageId)) return;
		emitted.add(messageId);
		entries.push({ kind: "group", messageId, seq, runs: groupRuns });
		previous = null;
	};

	for (const item of items) {
		switch (item.kind) {
			case "recovery": {
				const requests = item.runIds.flatMap((id) => {
					const run = runs.get(id);
					if (!run) return [];
					return [
						{
							run,
							source: messages.get(run.triggerMessageId),
							followUp: followUpRun(
								runsByTrigger.get(run.triggerMessageId) ?? [],
								run,
							),
						},
					];
				});
				entries.push({ ...item, requests });
				previous = null;
				break;
			}
			case "joined":
			case "artifact":
			case "acceptance":
			case "edition":
			case "reopened":
			case "check":
				entries.push(item);
				previous = null;
				break;
			case "run": {
				const run = runs.get(item.runId);
				if (run !== undefined) emitGroup(run.triggerMessageId, item.seq);
				break;
			}
			case "message": {
				if (replyIds.has(item.message.id)) break;
				const continued =
					previous !== null &&
					previous.authorId === item.message.authorId &&
					Date.parse(item.at) - Date.parse(previous.at) < groupWindowMs;
				entries.push({
					kind: "message",
					seq: item.seq,
					at: item.at,
					message: item.message,
					continued,
				});
				previous = { authorId: item.message.authorId, at: item.at };
				emitGroup(item.message.id, item.seq);
				break;
			}
			default: {
				const _exhaustive: never = item;
				return _exhaustive;
			}
		}
	}
	return entries;
};
