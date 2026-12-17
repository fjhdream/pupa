import type { EventBody } from "../../../../packages/contract/src/events.ts";
import {
	handoffLimits,
	resolveHandoff,
} from "../../../../packages/contract/src/handoff.ts";
import type {
	MemberId,
	MessageId,
} from "../../../../packages/contract/src/ids.ts";
import { newId } from "../../../../packages/contract/src/ids.ts";
import {
	loosensAccess,
	runPermissions,
} from "../../../../packages/contract/src/permissions.ts";
import type { RoomState, Run } from "../../../../packages/contract/src/room.ts";
import {
	concreteThinking,
	offersThinking,
	type Thinking,
} from "../../../../packages/contract/src/thinking.ts";

// The thinking values to store on a run for this agent: what the sender chose
// for this run, else what the member is configured with, made concrete for the
// runner and model.
export function runThinking(
	state: RoomState,
	agentId: MemberId,
	sent: ReadonlyArray<{ agentId: MemberId; thinking: Thinking }>,
): Thinking | undefined {
	const member = state.members.find((candidate) => candidate.id === agentId);
	if (member?.kind !== "agent") return undefined;
	const chosen = sent.findLast((item) => item.agentId === agentId)?.thinking;
	return concreteThinking(
		member.agent.runner,
		member.agent.model,
		chosen ?? member.agent.thinking,
	);
}

// A reply that ends with a pupa-handoff fence queues the named agent, with
// this reply as its request. The chain stops at handoffLimits.hopCap, and a
// runner that needs thinking values hands over only when the room can name
// them, so a handoff never queues a run the sender could not have queued.
export function handedOver(
	state: RoomState,
	run: Pick<Run, "id" | "agentId">,
	handle: string | null,
	replyMessageId: MessageId,
): EventBody[] {
	if (handle === null) return [];
	const handoff = resolveHandoff(handle, state.members, run.agentId);
	if (handoff === undefined) return [];
	const hop = (state.runs.get(run.id)?.hop ?? 1) + 1;
	if (hop > handoffLimits.hopCap) return [];
	const member = state.members.find((candidate) => candidate.id === handoff.to);
	if (member?.kind !== "agent") return [];
	// An agent whose permissions loosen its program's sandbox still waits for a
	// human. Which agents another agent may start is the room owner's call, and
	// this is the strict side of it.
	if (loosensAccess(runPermissions(member.agent))) return [];
	const thinking = offersThinking(member.agent.runner)
		? runThinking(state, handoff.to, [])
		: undefined;
	if (offersThinking(member.agent.runner) && thinking === undefined) return [];
	return [
		{
			kind: "run.queued",
			run: {
				id: newId.run(),
				agentId: handoff.to,
				triggerMessageId: replyMessageId,
				hop,
				...(thinking === undefined ? {} : { thinking }),
			},
		},
	];
}
