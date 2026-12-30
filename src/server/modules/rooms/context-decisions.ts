import {
	applyContext,
	type ContextPatch,
	type SharedContext,
} from "../../../../packages/contract/src/context.ts";
import type {
	EventBody,
	HumanMember,
} from "../../../../packages/contract/src/events.ts";
import type { MemberId } from "../../../../packages/contract/src/ids.ts";
import type { RoomState } from "../../../../packages/contract/src/room.ts";
import type { ContextBase } from "../../../../packages/contract/src/web-api.ts";

export function contextEvent(
	state: RoomState,
	authorId: MemberId,
	patches: readonly ContextPatch[],
): EventBody[] {
	if (patches.length === 0) return [];
	const applied = applyContext(state.context, patches);
	if (!applied.ok || applied.context === state.context) return [];
	return [{ kind: "context.patched", authorId, patches: [...patches] }];
}

function touchedFields(
	patches: readonly ContextPatch[],
): Array<keyof ContextBase> {
	return [
		...new Set(
			patches.flatMap((patch) =>
				patch.op === "advance-focus" || patch.op === "complete-focus"
					? (["focus", "decisions"] as const)
					: [patch.field],
			),
		),
	];
}

function fieldMatches(
	current: SharedContext[keyof SharedContext],
	expected: ContextBase[keyof ContextBase],
) {
	if (typeof current === "string") return current === expected;
	return (
		Array.isArray(expected) &&
		current.length === expected.length &&
		current.every((item, index) => item === expected[index])
	);
}

export function patchContext(
	state: RoomState,
	by: HumanMember,
	patches: readonly ContextPatch[],
	base: ContextBase,
):
	| { ok: true; events: EventBody[] }
	| { ok: false; reason: "invalid" | "stale" } {
	if (patches.length === 0) return { ok: false, reason: "invalid" };
	for (const field of touchedFields(patches)) {
		const expected = base[field];
		if (expected === undefined) return { ok: false, reason: "invalid" };
		if (!fieldMatches(state.context[field], expected)) {
			return { ok: false, reason: "stale" };
		}
	}
	const applied = applyContext(state.context, patches);
	if (!applied.ok) return { ok: false, reason: "invalid" };
	if (applied.context === state.context) return { ok: true, events: [] };
	return {
		ok: true,
		events: [
			{ kind: "context.patched", authorId: by.id, patches: [...patches] },
		],
	};
}

export function driftedFrom(
	seen: SharedContext | undefined,
	current: SharedContext,
	patches: readonly ContextPatch[],
): boolean {
	return (
		seen !== undefined &&
		touchedFields(patches).some(
			(field) => !fieldMatches(current[field], seen[field]),
		)
	);
}
