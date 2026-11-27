import { z } from "zod";

export const contextLimits = {
	text: 500,
	summary: 2_000,
	items: 40,
	patches: 20,
} as const;

const listField = z.enum(["constraints", "decisions", "openQuestions"]);
export type ListField = z.infer<typeof listField>;

const item = z.string().trim().min(1).max(contextLimits.text);

export const ContextPatch = z.discriminatedUnion("op", [
	z.object({
		op: z.literal("set"),
		field: z.enum(["goal", "focus", "summary"]),
		value: z.string().trim().max(contextLimits.summary),
	}),
	z.object({
		op: z.literal("set-list"),
		field: listField,
		value: z.array(item).max(contextLimits.items),
	}),
	z.object({
		op: z.literal("append"),
		field: listField,
		value: item,
	}),
	z.object({
		op: z.literal("replace"),
		field: listField,
		index: z.number().int().nonnegative(),
		value: item,
	}),
	z.object({
		op: z.literal("remove"),
		field: listField,
		index: z.number().int().nonnegative(),
	}),
	z.object({
		op: z.literal("advance-focus"),
		focus: item,
	}),
	z.object({ op: z.literal("complete-focus") }),
]);
export type ContextPatch = z.infer<typeof ContextPatch>;

export const SharedContext = z.object({
	goal: z.string().max(contextLimits.text),
	constraints: z.array(item).max(contextLimits.items),
	decisions: z.array(item).max(contextLimits.items),
	openQuestions: z.array(item).max(contextLimits.items),
	focus: z.string().max(contextLimits.text),
	summary: z.string().max(contextLimits.summary),
});
export type SharedContext = z.infer<typeof SharedContext>;

export const emptyContext: SharedContext = {
	goal: "",
	constraints: [],
	decisions: [],
	openQuestions: [],
	focus: "",
	summary: "",
};

export type OpeningStep = {
	title: string;
	brief: string;
	workspaceDir: string | null;
};

const oneLine = (value: string) => value.trim().replace(/\s+/gu, " ");

const highSurrogate = (text: string, index: number) => {
	const code = text.charCodeAt(index);
	return code >= 0xd800 && code <= 0xdbff;
};

const lowSurrogate = (text: string, index: number) => {
	const code = text.charCodeAt(index);
	return code >= 0xdc00 && code <= 0xdfff;
};

const clip = (text: string, max: number) => {
	if (text.length <= max) return text;
	let end = Math.max(0, max - 1);
	if (end > 0 && highSurrogate(text, end - 1)) end -= 1;
	return `${text.slice(0, end)}…`;
};

const clipTail = (text: string, max: number) => {
	if (text.length <= max) return text;
	let start = text.length - (max - 1);
	if (lowSurrogate(text, start)) start += 1;
	return `…${text.slice(start)}`;
};

const titleStandsAlone = (detail: string, name: string) => {
	if (name === "" || !detail.startsWith(name)) return false;
	const next = detail.charAt(name.length);
	return next === "" || !/\p{L}|\p{N}/u.test(next);
};

const directoryName = (workspaceDir: string): string => {
	const trimmed = oneLine(workspaceDir).replace(/[\\/]+$/u, "");
	const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
	const name = slash < 0 ? trimmed : trimmed.slice(slash + 1);
	return name === "" || name === "." || name === ".." ? "" : name;
};

export const openingFocus = ({
	title,
	brief,
	workspaceDir,
}: OpeningStep): string => {
	const name = oneLine(title);
	const detail = oneLine(brief);
	const body =
		detail === "" || detail === name
			? name
			: name === "" || titleStandsAlone(detail, name)
				? detail
				: `${name}。${detail}`;
	const place = workspaceDir === null ? "" : directoryName(workspaceDir);
	const limit = contextLimits.text;
	if (place === "") return clip(body, limit);
	const lead = `在 ${place}：`;
	if (lead.length < limit) return lead + clip(body, limit - lead.length);
	return clipTail(`在 ${place}`, limit);
};

export type ApplyResult =
	| { ok: true; context: SharedContext }
	| { ok: false; reason: string };

const reject = (reason: string): ApplyResult => ({ ok: false, reason });

const withList = (
	context: SharedContext,
	field: ListField,
	value: readonly string[],
): SharedContext => ({ ...context, [field]: [...value] });

const keepFocus = (context: SharedContext): ApplyResult => {
	const focus = context.focus.trim();
	if (focus === "") return { ok: true, context };
	if (context.decisions.includes(focus)) {
		return { ok: true, context: { ...context, focus: "" } };
	}
	if (context.decisions.length >= contextLimits.items) {
		return reject("decisions are full, so the current focus cannot be kept");
	}
	return {
		ok: true,
		context: {
			...context,
			decisions: [...context.decisions, focus],
			focus: "",
		},
	};
};

const applyOne = (context: SharedContext, patch: ContextPatch): ApplyResult => {
	switch (patch.op) {
		case "set": {
			const limit =
				patch.field === "summary" ? contextLimits.summary : contextLimits.text;
			if (patch.value.length > limit) return reject("value is too long");
			if (context[patch.field] === patch.value) return { ok: true, context };
			return { ok: true, context: { ...context, [patch.field]: patch.value } };
		}
		case "set-list":
			return { ok: true, context: withList(context, patch.field, patch.value) };
		case "append": {
			const items = context[patch.field];
			if (items.length >= contextLimits.items) {
				return reject(`${patch.field} is full`);
			}
			return {
				ok: true,
				context: withList(context, patch.field, [...items, patch.value]),
			};
		}
		case "replace": {
			const items = context[patch.field];
			if (items[patch.index] === undefined)
				return reject("index is outside the list");
			const next = items.map((value, index) =>
				index === patch.index ? patch.value : value,
			);
			return { ok: true, context: withList(context, patch.field, next) };
		}
		case "remove": {
			const items = context[patch.field];
			if (items[patch.index] === undefined)
				return reject("index is outside the list");
			return {
				ok: true,
				context: withList(
					context,
					patch.field,
					items.filter((_, index) => index !== patch.index),
				),
			};
		}
		case "advance-focus": {
			if (patch.focus === context.focus) return { ok: true, context };
			const kept = keepFocus(context);
			if (!kept.ok) return kept;
			return { ok: true, context: { ...kept.context, focus: patch.focus } };
		}
		case "complete-focus":
			return keepFocus(context);
		default: {
			const _exhaustive: never = patch;
			return _exhaustive;
		}
	}
};

export const applyContext = (
	context: SharedContext,
	patches: readonly ContextPatch[],
): ApplyResult => {
	let current = context;
	for (const patch of patches) {
		const applied = applyOne(current, patch);
		if (!applied.ok) return applied;
		current = applied.context;
	}
	return { ok: true, context: current };
};
