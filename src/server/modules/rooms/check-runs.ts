import type { CheckOutcome } from "../../../../packages/contract/src/checks.ts";
import type { EventBody } from "../../../../packages/contract/src/events.ts";
import type {
	CheckId,
	MessageId,
} from "../../../../packages/contract/src/ids.ts";
import { newId } from "../../../../packages/contract/src/ids.ts";
import type {
	RoomCheck,
	RoomState,
	Run,
} from "../../../../packages/contract/src/room.ts";

// What this room agreed to run. An undecided or dropped check never runs: a
// command runs because a person said it decides this delivery, not because an
// agent wrote it.
export function agreedChecks(state: RoomState): RoomCheck[] {
	return [...state.checks.values()].filter(
		(check) =>
			check.decision?.agreed === true && check.decision.authorizesRun === true,
	);
}

export interface CheckRunOutcome {
	checkId: CheckId;
	outcome: CheckOutcome;
}

// What the room records after running the checks it agreed to, and the one
// repair run a failure buys. A failing check is red and blocks nothing: the
// delivery goes on, and the agent gets one more turn to fix it.
export function checkRunEvents(
	state: RoomState,
	run: Pick<Run, "id" | "agentId">,
	outcomes: readonly CheckRunOutcome[],
	replyMessageId: MessageId,
): EventBody[] {
	const known = outcomes.filter(({ checkId }) => {
		const check = state.checks.get(checkId);
		return check !== undefined && check.decision?.agreed === true;
	});
	if (known.length === 0) return [];
	const ran: EventBody[] = known.map(({ checkId, outcome }) => ({
		kind: "check.ran",
		checkId,
		runId: run.id,
		outcome,
	}));
	const failedCount = known.filter(
		({ outcome }) => outcome.status === "failed",
	).length;
	if (failedCount === 0) return ran;
	// A repair run is itself checked, and its own red checks buy nothing, so a
	// failing check costs one extra run and never a loop.
	if (state.runs.get(run.id)?.repair === true) return ran;
	const member = state.members.find(
		(candidate) => candidate.id === run.agentId,
	);
	if (member?.kind !== "agent") return ran;
	const failed = state.runs.get(run.id);
	return [
		...ran,
		{
			kind: "run.queued",
			run: {
				id: newId.run(),
				agentId: run.agentId,
				triggerMessageId: replyMessageId,
				repair: true,
				...(failed?.hop === undefined ? {} : { hop: failed.hop }),
				// The repair works the way the run that failed worked. A person
				// who held this turn's files back did not ask for them to go out
				// because a check went red, and a turn someone paid to think
				// harder about is repaired with the same thinking.
				...(failed?.sync === undefined ? {} : { sync: failed.sync }),
				...(failed?.thinking === undefined
					? {}
					: { thinking: failed.thinking }),
			},
		},
	];
}
