import type { SharedContext } from "@pupa/contract/context.ts";
import type { EventBody } from "@pupa/contract/events.ts";
import { emptyRoom, type RoomState, reduceRoom } from "@pupa/contract/room.ts";
import type { Delivery } from "@pupa/contract/web-api.ts";
import {
	at,
	ids,
	members,
	person,
	type SourceScenario,
	sourceOf,
	writer,
} from "./samples.ts";

function published(
	id: number,
	lineageKey: string,
	name: string,
	version: number,
	source: SourceScenario,
): EventBody {
	return {
		kind: "artifact.published",
		artifact: {
			id: ids.artifact(id),
			lineageKey,
			name,
			version,
			parentArtifactId: null,
			source: sourceOf(source),
			createdBy: writer,
			runId: null,
			workspaceId: null,
		},
	};
}

function posted(name: string, body: string, byPerson = true): EventBody {
	return {
		kind: "message.posted",
		message: {
			id: ids.message(name),
			authorId: byPerson ? person : writer,
			body,
			mentions: byPerson ? [writer] : [],
		},
	};
}

const joined: EventBody[] = members().map((member) => ({
	kind: "member.joined",
	member,
}));

const discussed: EventBody[] = [
	posted("request", "@xiaoman 写一份两周的发布计划。"),
	{
		kind: "run.queued",
		run: {
			id: ids.run("writer"),
			agentId: writer,
			triggerMessageId: ids.message("request"),
		},
	},
	{ kind: "run.started", runId: ids.run("writer") },
	{
		kind: "run.progress",
		runId: ids.run("writer"),
		step: {
			kind: "tool",
			callId: "write",
			tool: "Write",
			summary: "发布计划.md",
		},
	},
	{
		kind: "run.progress",
		runId: ids.run("writer"),
		step: { kind: "tool-result", callId: "write", ok: true },
	},
	posted("reply", "写好了，第一周备料，第二周发布。", false),
	{
		kind: "run.finished",
		runId: ids.run("writer"),
		outcome: { kind: "succeeded", replyMessageId: ids.message("reply") },
	},
];

const delivered: EventBody[] = [
	published(1, "plan", "发布计划.md", 1, "file"),
	{
		kind: "artifact.accepted",
		artifactId: ids.artifact(1),
		lineageKey: "plan",
		acceptedBy: person,
		strategy: "manual",
	},
	published(2, "plan", "发布计划.md", 2, "file"),
	published(11, "site", "活动页改版", 1, "code"),
	published(12, "scope", "首发范围", 1, "decision"),
];

const signedOff: EventBody = {
	kind: "edition.finalized",
	edition: {
		id: ids.edition(1),
		number: 1,
		summary: "两周发布计划，含分工与验收标准",
		artifactIds: [ids.artifact(2), ids.artifact(11), ids.artifact(12)],
		basedOnEditionId: null,
	},
	finalizedBy: person,
	strategy: "manual",
};

const syncFailed: EventBody = {
	kind: "workspace.updated",
	workspaceId: ids.workspace,
	memberId: writer,
	backing: { kind: "remote-desk" },
	syncMode: "auto",
	lastSyncError: "网络中断，文件没有传完。",
};

/** Everything a room holds: its people, messages, runs and deliverables. */
export function room({
	scenario = "in-review",
}: {
	scenario?:
		| "in-review"
		| "in-progress"
		| "signed-off"
		| "sync-error"
		| "just-created";
} = {}): RoomState {
	const events: Record<typeof scenario, EventBody[]> = {
		"in-review": [...joined, ...discussed, ...delivered],
		"in-progress": [...joined, ...discussed],
		"signed-off": [...joined, ...discussed, ...delivered, signedOff],
		"sync-error": [...joined, ...discussed, ...delivered, syncFailed],
		"just-created": joined.slice(0, 1),
	};
	return events[scenario].reduce(
		(state, event, index) =>
			reduceRoom(state, {
				...event,
				deliveryId: ids.delivery(),
				seq: index + 1,
				at: at(`10:${String(index).padStart(2, "0")}:00`),
			}),
		emptyRoom,
	);
}

const titles = ["秋季发布计划", "官网改版", "用户访谈整理"] as const;

export function delivery(
	{
		title = "",
		status = "working",
	}: {
		title?: string;
		status?: "working" | "review" | "final";
	} = {},
	index = 0,
): Delivery {
	return {
		id: ids.delivery(index),
		title: title || (titles[index % titles.length] ?? titles[0]),
		brief: "",
		ownerId: person,
		createdAt: at("09:00:00"),
		reviewStatus: status,
	};
}

function lines(text: string) {
	return text
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "");
}

/** What a room agreed on. Each line of a list is one item. */
export function sharedContext({
	focus = "定下第一周的分工",
	goal = "两周内发布秋季活动",
	constraints = "预算不超过 5 万\n只做网页版",
	decisions = "先发邀请制内测",
	openQuestions = "谁来写发布公告？",
}: {
	focus?: string;
	goal?: string;
	constraints?: string;
	decisions?: string;
	openQuestions?: string;
} = {}): SharedContext {
	return {
		focus,
		goal,
		constraints: lines(constraints),
		decisions: lines(decisions),
		openQuestions: lines(openQuestions),
		summary: "",
	};
}
