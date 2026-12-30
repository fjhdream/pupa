import {
	applyContext,
	type SharedContext,
} from "../../../../packages/contract/src/context.ts";
import type {
	EventBody,
	RunFailure,
} from "../../../../packages/contract/src/events.ts";
import { newId } from "../../../../packages/contract/src/ids.ts";
import { parseMentions } from "../../../../packages/contract/src/mentions.ts";
import type { RoomState, Run } from "../../../../packages/contract/src/room.ts";
import type { UnpushedWork } from "../../../../packages/contract/src/workspaces.ts";
import { handedOver } from "./agent-handoff.ts";
import { type CheckRunOutcome, checkRunEvents } from "./check-runs.ts";
import { proposeChecks } from "./checks.ts";
import { contextEvent, driftedFrom } from "./context-decisions.ts";
import {
	buildDeliverableRunEvents,
	parseReplyControlFences,
	resolveRepliedBody,
} from "./deliverable-reply.ts";

export type RunEnd =
	| {
			kind: "replied";
			reply: string;
			// What the agreed checks did when the room ran them against this
			// reply. Absent when the room ran none, as on a member's machine.
			checks?: readonly CheckRunOutcome[];
			// Why the workspace did not sync after this reply.
			syncError?: string | undefined;
			// Commits the run left on the member's computer.
			unpushed?: UnpushedWork | undefined;
	  }
	| { kind: "failed"; failure: RunFailure }
	| { kind: "aborted" };

export function runFailed(
	run: Pick<Run, "id">,
	failure: RunFailure,
): EventBody {
	return {
		kind: "run.finished",
		runId: run.id,
		outcome: { kind: "failed", failure },
	};
}

export function finishRun(
	state: RoomState,
	run: Pick<Run, "id" | "agentId">,
	end: RunEnd,
	seen?: SharedContext,
): EventBody[] {
	switch (end.kind) {
		case "aborted":
			return [
				{ kind: "run.finished", runId: run.id, outcome: { kind: "cancelled" } },
			];
		case "failed":
			return [runFailed(run, end.failure)];
		case "replied": {
			const controls = parseReplyControlFences(end.reply);
			const drifted = driftedFrom(seen, state.context, controls.patches);
			const applied =
				drifted || controls.patches.length === 0
					? null
					: applyContext(state.context, controls.patches);
			const accepted = drifted || applied?.ok === true;
			const rejected = applied !== null && !applied.ok;
			const changed = applied?.ok === true && applied.context !== state.context;
			const patches = changed
				? contextEvent(state, run.agentId, controls.patches)
				: [];
			const deliverables = buildDeliverableRunEvents(
				state,
				run,
				controls.deliverable,
			);
			const checks = proposeChecks(state, run.agentId, controls.checks);
			const body = resolveRepliedBody({
				body: controls.body,
				contextChanged: changed,
				contextAccepted: accepted,
				contextRejectedOrDrifted: drifted || rejected,
				deliverables,
				proposedChecks: checks.length,
			});
			const unpushed =
				end.unpushed === undefined ? {} : { unpushed: end.unpushed };
			if (body === "") {
				return [{ ...runFailed(run, { reason: "no-reply" }), ...unpushed }];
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
				...patches,
				...deliverables.events,
				...checks,
				{
					kind: "run.finished",
					runId: run.id,
					outcome: { kind: "succeeded", replyMessageId: id },
					...unpushed,
				},
				...handedOver(state, run, controls.handoff, id),
				...checkRunEvents(state, run, end.checks ?? [], id),
			];
		}
		default: {
			const _exhaustive: never = end;
			return _exhaustive;
		}
	}
}
