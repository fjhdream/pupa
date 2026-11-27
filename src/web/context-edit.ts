import {
	type ContextPatch,
	contextLimits,
	type ListField,
} from "../../packages/contract/src/context.ts";

const sameList = (left: readonly string[], right: readonly string[]) =>
	left.length === right.length &&
	left.every((item, index) => item === right[index]);

export const patchesForText = (
	field: "goal" | "focus" | "summary",
	before: string,
	after: string,
): ContextPatch[] => {
	const value = after.trim();
	return value === before ? [] : [{ op: "set", field, value }];
};

export const saveTextEdit = (
	field: "goal" | "focus" | "summary",
	base: string,
	draft: string,
	live: string,
): { ok: true; patches: ContextPatch[] } | { ok: false } =>
	base === live
		? { ok: true, patches: patchesForText(field, live, draft) }
		: { ok: false };

export const patchesForList = (
	field: ListField,
	before: readonly string[],
	after: readonly string[],
): ContextPatch[] => {
	const next = after
		.map((entry) => entry.trim())
		.filter((entry) => entry !== "");
	if (sameList(before, next)) return [];
	const capped = (patches: ContextPatch[]) =>
		patches.length <= contextLimits.patches
			? patches
			: [{ op: "set-list" as const, field, value: next }];
	if (next.length === before.length) {
		return capped(
			next.flatMap((value, index) =>
				value === before[index]
					? []
					: [{ op: "replace" as const, field, index, value }],
			),
		);
	}
	if (
		next.length > before.length &&
		before.every((entry, index) => next[index] === entry)
	) {
		return capped(
			next
				.slice(before.length)
				.map((value) => ({ op: "append" as const, field, value })),
		);
	}
	return [{ op: "set-list", field, value: next }];
};

export const saveListEdit = (
	field: ListField,
	base: readonly string[],
	draft: readonly string[],
	live: readonly string[],
): { ok: true; patches: ContextPatch[] } | { ok: false } =>
	sameList(base, live)
		? { ok: true, patches: patchesForList(field, live, draft) }
		: { ok: false };
