import type { CheckDraft } from "../../../../packages/contract/src/checks.ts";
import { checkLimits } from "../../../../packages/contract/src/checks.ts";
import type {
	EventBody,
	Member,
} from "../../../../packages/contract/src/events.ts";
import type {
	CheckId,
	MemberId,
} from "../../../../packages/contract/src/ids.ts";
import { newId } from "../../../../packages/contract/src/ids.ts";
import type { RoomState } from "../../../../packages/contract/src/room.ts";

// What a pupa-check fence proposed becomes a proposal, and nothing more. An
// agent that could agree to its own checks would be writing its own grade, so
// the room waits for a person.
export function proposeChecks(
	state: RoomState,
	proposedBy: MemberId,
	drafts: readonly CheckDraft[],
): EventBody[] {
	// An agent that says the same check again in a later reply is repeating
	// itself, not asking for a second one. The room already holds that check,
	// with whatever the person decided about it.
	const held = new Set(
		[...state.checks.values()].map((check) => check.command.trim()),
	);
	const room = checkLimits.perRoom - state.checks.size;
	const checks = drafts
		.filter((draft) => !held.has(draft.command.trim()))
		.slice(0, Math.max(0, room))
		.map((draft) => ({ ...draft, id: newId.check() }));
	return checks.length === 0
		? []
		: [{ kind: "check.proposed", proposedBy, checks }];
}

export type CheckDecision =
	| { ok: true; events: EventBody[] }
	| { ok: false; reason: "forbidden" | "not_found" };

// A human freezing or dropping one proposed check. Deciding the same way
// twice writes nothing, and a human may change an earlier answer, since a
// check that no longer describes the delivery should not hold it back.
export function decideCheck(
	state: RoomState,
	actor: Member,
	checkId: CheckId,
	agreed: boolean,
	authorizesRun = false,
): CheckDecision {
	if (actor.kind !== "human") return { ok: false, reason: "forbidden" };
	const check = state.checks.get(checkId);
	if (check === undefined) return { ok: false, reason: "not_found" };
	const decided = check.decision;
	// Saying the same thing again writes nothing, but letting the room run a
	// check it was only showing is a new answer.
	if (
		decided?.agreed === agreed &&
		(decided.authorizesRun === true || !authorizesRun)
	) {
		return { ok: true, events: [] };
	}
	return {
		ok: true,
		events: [
			{
				kind: "check.decided",
				checkId,
				by: actor.id,
				agreed,
				...(authorizesRun ? { authorizesRun: true } : {}),
			},
		],
	};
}
