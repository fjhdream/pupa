import type { AddAgentRequest, PostMessageRequest } from "../shared/api.ts";
import type { EventBody } from "../shared/events.ts";
import { type MemberId, type MessageId, newId } from "../shared/ids.ts";
import { parseMentions } from "../shared/mentions.ts";
import type { RoomState, Run } from "../shared/room.ts";

export type Decision<Id, Rejection extends string> =
	| { ok: true; id: Id; events: EventBody[] }
	| { ok: false; rejection: Rejection };

export const addAgent = (
	state: RoomState,
	request: AddAgentRequest,
): Decision<MemberId, "handle_taken"> => {
	if (state.members.some((member) => member.handle === request.handle)) {
		return { ok: false, rejection: "handle_taken" };
	}
	const id = newId.member();
	return {
		ok: true,
		id,
		events: [
			{
				kind: "member.joined",
				member: {
					id,
					kind: "agent",
					handle: request.handle,
					displayName: request.displayName,
					agent: request.agent,
				},
			},
		],
	};
};

export const postMessage = (
	state: RoomState,
	request: PostMessageRequest,
): Decision<MessageId, "author_not_human_member"> => {
	const author = state.members.find((member) => member.id === request.authorId);
	if (author?.kind !== "human") {
		return { ok: false, rejection: "author_not_human_member" };
	}
	const id = newId.message();
	const mentions = parseMentions(request.body, state.members);
	const agentIds = new Set(
		state.members
			.filter((member) => member.kind === "agent")
			.map((member) => member.id),
	);
	return {
		ok: true,
		id,
		events: [
			{
				kind: "message.posted",
				message: { id, authorId: author.id, body: request.body, mentions },
			},
			...mentions
				.filter((memberId) => agentIds.has(memberId))
				.map(
					(agentId): EventBody => ({
						kind: "run.queued",
						run: { id: newId.run(), agentId, triggerMessageId: id },
					}),
				),
		],
	};
};

export type RunEnd =
	| { kind: "replied"; reply: string }
	| { kind: "failed"; error: string }
	| { kind: "aborted" };

export const finishRun = (
	state: RoomState,
	run: Pick<Run, "id" | "agentId">,
	end: RunEnd,
): EventBody[] => {
	switch (end.kind) {
		case "aborted":
			return [
				{ kind: "run.finished", runId: run.id, outcome: { kind: "cancelled" } },
			];
		case "failed":
			return [
				{
					kind: "run.finished",
					runId: run.id,
					outcome: { kind: "failed", error: end.error },
				},
			];
		case "replied": {
			const body = end.reply.trim();
			if (body === "") {
				return [
					{
						kind: "run.finished",
						runId: run.id,
						outcome: {
							kind: "failed",
							error:
								"The agent finished without writing a reply. Mention it again with a more specific request.",
						},
					},
				];
			}
			const id = newId.message();
			return [
				{
					kind: "message.posted",
					message: {
						id,
						authorId: run.agentId,
						body,
						mentions: parseMentions(body, state.members),
					},
				},
				{
					kind: "run.finished",
					runId: run.id,
					outcome: { kind: "succeeded", replyMessageId: id },
				},
			];
		}
		default: {
			const _exhaustive: never = end;
			return _exhaustive;
		}
	}
};

export const abandonUnfinishedRuns = (state: RoomState): EventBody[] =>
	[...state.runs.values()]
		.filter((run) => run.status.kind !== "finished")
		.map((run) => ({
			kind: "run.finished",
			runId: run.id,
			outcome: {
				kind: "failed",
				error:
					"The server restarted before this run finished. Mention the agent again to retry.",
			},
		}));
