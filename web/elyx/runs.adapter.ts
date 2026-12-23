import type { RunFailure, RunStep } from "@pupa/contract/events.ts";
import type { MemberId, OwnerCommandId, RunId } from "@pupa/contract/ids.ts";
import type { RoomCommand } from "@pupa/contract/owner-commands.ts";
import type { Run, RunStatus } from "@pupa/contract/room.ts";
import type { BlockedAgents, RestingAgents } from "../src/agent-readiness.ts";
import type { RunAsks } from "../src/features/runs/owner-asks.ts";
import type { GroupedRun, WatchLine } from "../src/features/runs/run-group.ts";
import { pairSteps, type StepView } from "../src/features/runs/run-view.ts";
import { at, ids, person, reviewer, writer } from "./samples.ts";

function tool(
	callId: string,
	name: string,
	summary: string,
	ok?: boolean,
): RunStep[] {
	return [
		{ kind: "tool", callId, tool: name, summary },
		...(ok === undefined ? [] : [{ kind: "tool-result" as const, callId, ok }]),
	];
}

const doneSteps = [
	...tool("read", "Read", "发布计划.md", true),
	...tool("edit", "Edit", "把四周的排期压缩成两周", true),
	...tool("test", "Bash", "pnpm test", true),
];
const liveSteps = [
	...doneSteps.slice(0, 4),
	...tool("test", "Bash", "pnpm test"),
];
const failedSteps = [
	...doneSteps.slice(0, 4),
	...tool("test", "Bash", "pnpm test", false),
];

function run(
	agentId: MemberId,
	status: RunStatus,
	steps: readonly RunStep[] = [],
): Run {
	return {
		id: ids.run(agentId === writer ? "writer" : "reviewer"),
		agentId,
		triggerMessageId: ids.message("request"),
		queuedAt: at("11:57:00"),
		steps,
		nextBatch: 0,
		status,
	};
}

const startedAt = at("11:57:30");
const finishedAt = at("11:59:10");

function succeeded(agentId: MemberId, body: string): GroupedRun {
	const id = ids.message(agentId === writer ? "writerreply" : "reviewreply");
	return {
		run: run(
			agentId,
			{
				kind: "finished",
				startedAt,
				finishedAt,
				outcome: { kind: "succeeded", replyMessageId: id },
			},
			doneSteps,
		),
		reply: {
			kind: "message",
			seq: 4,
			at: finishedAt,
			message: { id, authorId: agentId, body, mentions: [] },
		},
	};
}

function failed(failure: RunFailure, steps: readonly RunStep[]): GroupedRun {
	return {
		run: run(
			writer,
			{
				kind: "finished",
				startedAt,
				finishedAt,
				outcome: { kind: "failed", failure },
			},
			steps,
		),
		reply: null,
	};
}

function live(agentId: MemberId, status: RunStatus, steps?: RunStep[]) {
	return {
		run: run(agentId, status, steps),
		reply: null,
	};
}

/** The runs that one message started. */
export function groupedRuns({
	scenario = "done",
}: {
	scenario?:
		| "done"
		| "working"
		| "two-agents-working"
		| "queued"
		| "waiting-for-machine"
		| "failed"
		| "machine-offline"
		| "stopped";
} = {}): readonly GroupedRun[] {
	switch (scenario) {
		case "done":
			return [
				succeeded(
					writer,
					"已经改成两周，草稿放在交付文件里，请先看第一周的安排。",
				),
			];
		case "working":
			return [live(writer, { kind: "running", startedAt }, liveSteps)];
		case "two-agents-working":
			return [
				live(writer, { kind: "running", startedAt }, liveSteps),
				live(reviewer, { kind: "queued" }),
			];
		case "queued":
			return [live(writer, { kind: "queued" })];
		case "waiting-for-machine":
			return [
				live(writer, {
					kind: "waiting",
					startedAt,
					since: finishedAt,
					deadline: at("12:04:00"),
				}),
			];
		case "failed":
			return [
				failed(
					{ reason: "agent", detail: "测试没有通过，已停在最后一步。" },
					failedSteps,
				),
			];
		case "machine-offline":
			return [
				failed({ reason: "machine-offline", machineName: "工作室 Mac" }, []),
			];
		case "stopped":
			return [
				{
					run: run(
						writer,
						{
							kind: "finished",
							startedAt,
							finishedAt,
							outcome: { kind: "cancelled" },
						},
						doneSteps.slice(0, 2),
					),
					reply: null,
				},
			];
		default: {
			const _exhaustive: never = scenario;
			return _exhaustive;
		}
	}
}

/** The room's runs, which say whether an agent is repairing a failed check. */
export function runById({
	repair = "none",
}: {
	repair?: "none" | "in-progress" | "failed";
} = {}): ReadonlyMap<RunId, Run> {
	const status: RunStatus =
		repair === "in-progress"
			? { kind: "running", startedAt }
			: {
					kind: "finished",
					startedAt,
					finishedAt,
					outcome: { kind: "cancelled" },
				};
	const one: Run = { ...run(writer, status), repair: repair !== "none" };
	return new Map([[one.id, one]]);
}

/** Which other agents' runs the first agent reads while it works. */
export function watchesByAsker({
	watching = "nobody",
}: {
	watching?: "nobody" | "a-live-run" | "a-finished-run";
} = {}): ReadonlyMap<RunId, readonly WatchLine[]> {
	if (watching === "nobody") return new Map();
	return new Map([
		[
			ids.run("writer"),
			[
				{
					runId: ids.run("reviewer"),
					handle: "jiaodui",
					reading: watching === "a-live-run",
				},
			],
		],
	]);
}

/** Why the first agent can't run now. */
export function blockedAgents({
	state = "none",
}: {
	state?: "none" | "offline" | "checking" | "not-ready" | "revoked";
} = {}): BlockedAgents {
	if (state === "none") return new Map();
	const hints = {
		offline: "「工作室 Mac」没有连接，请先打开那台电脑上的 Pupa。",
		checking: "正在检查「工作室 Mac」上的程序。",
		"not-ready": "「工作室 Mac」上的 Claude Code 还没有登录。",
		revoked: "「工作室 Mac」已被移除。",
	};
	return new Map([
		[writer, { state, machineName: "工作室 Mac", hint: hints[state] }],
	]);
}

/** A computer that is starting or asleep, and wakes for the first agent. */
export function restingAgents({
	state = "none",
}: {
	state?: "none" | "preparing" | "asleep";
} = {}): RestingAgents {
	return state === "none" ? new Map() : new Map([[writer, state]]);
}

/** One run on its own, as an owner's request and the step list show it. */
export function singleRun(): Run {
	return run(writer, { kind: "running", startedAt }, liveSteps);
}

export function runSteps(): readonly StepView[] {
	return pairSteps(liveSteps, false);
}

/** A command an agent wants to run with its computer owner's rights. */
export function ownerCommand({
	command = "git push origin main",
	folder = "",
}: {
	command?: string;
	folder?: string;
} = {}): RoomCommand {
	return {
		id: "ocm_push000000000000" as OwnerCommandId,
		command,
		reason: "把改好的发布计划推送到仓库。",
		...(folder === "" ? {} : { cwd: folder }),
		runId: ids.run("writer"),
		agentId: writer,
		ownerId: person,
		requestedAt: finishedAt,
		status: { kind: "waiting" },
	};
}

/** What the first agent's run asked its computer's owner. */
export function runAsks({
	request = "none",
}: {
	request?: "none" | "waiting" | "allowed" | "refused";
} = {}): ReadonlyMap<RunId, RunAsks> {
	if (request === "none") return new Map();
	const asked = ownerCommand();
	const waiting = request === "waiting";
	return new Map([
		[
			ids.run("writer"),
			{
				holding: waiting,
				open: waiting ? [asked] : [],
				answered: waiting
					? []
					: [
							{
								id: asked.id,
								by: person,
								allowed: request === "allowed",
								command: asked.command,
							},
						],
				owed: [],
			},
		],
	]);
}
