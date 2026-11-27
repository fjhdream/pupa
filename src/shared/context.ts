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

const fencePayload = z.object({
	patches: z.array(ContextPatch).min(1).max(contextLimits.patches),
});

const readFence = (lines: readonly string[], start: number, marker: string) => {
	let index = start + 1;
	while (index < lines.length && !closesFence(lines[index] ?? "", marker)) {
		index += 1;
	}
	const closed = index < lines.length;
	return { closed, end: closed ? index + 1 : lines.length };
};

const contextPatches = (json: string): ContextPatch[] | undefined => {
	let parsed: unknown;
	try {
		parsed = JSON.parse(json.trim());
	} catch {
		return undefined;
	}
	const result = fencePayload.safeParse(parsed);
	return result.success ? result.data.patches : undefined;
};

export const readContextReply = (
	reply: string,
): { body: string; patches: ContextPatch[] } => {
	const lines = reply.split("\n");
	const kept: string[] = [];
	const patches: ContextPatch[] = [];
	let removed = false;
	let index = 0;
	while (index < lines.length) {
		const line = lines[index] ?? "";
		const marker = openFence(line);
		if (marker === undefined) {
			kept.push(line);
			index += 1;
			continue;
		}
		const block = readFence(lines, index, marker);
		const info = line.slice(line.indexOf(marker) + marker.length);
		const found =
			marker === "```" && info.startsWith("pupa-context") && block.closed
				? contextPatches(lines.slice(index + 1, block.end - 1).join("\n"))
				: undefined;
		const terminal = lines.slice(block.end).every((rest) => rest.trim() === "");
		if (
			found !== undefined &&
			terminal &&
			patches.length + found.length <= contextLimits.patches
		) {
			patches.push(...found);
			removed = true;
		} else {
			kept.push(...lines.slice(index, block.end));
		}
		index = block.end;
	}
	return { body: removed ? kept.join("\n").trim() : reply, patches };
};

const indentColumns = (line: string) => {
	let columns = 0;
	for (const char of line) {
		if (char === " ") columns += 1;
		else if (char === "\t") columns += 4 - (columns % 4);
		else break;
	}
	return columns;
};

const openFence = (line: string) => {
	const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
	if (match === null) return undefined;
	const marker = match[2] ?? "";
	const info = match[3] ?? "";
	if (marker.startsWith("`") && info.includes("`")) return undefined;
	return marker;
};

const closesFence = (line: string, marker: string) => {
	const char = marker[0] ?? "";
	return new RegExp(`^ {0,3}${char}{${marker.length},}[ \\t]*$`).test(line);
};

const visibleText = (body: string) => {
	const lines = body.split("\n");
	const kept: string[] = [];
	let index = 0;
	while (index < lines.length) {
		const line = lines[index] ?? "";
		const marker = openFence(line);
		if (marker !== undefined) {
			index += 1;
			while (index < lines.length && !closesFence(lines[index] ?? "", marker)) {
				index += 1;
			}
			if (index < lines.length) index += 1;
			kept.push("");
			continue;
		}
		const previous = kept[kept.length - 1];
		const blockStart = previous === undefined || previous.trim() === "";
		if (blockStart && indentColumns(line) >= 4 && line.trim() !== "") {
			index += 1;
			while (index < lines.length) {
				const current = lines[index] ?? "";
				if (current.trim() === "") {
					let ahead = index + 1;
					while (ahead < lines.length && (lines[ahead] ?? "").trim() === "") {
						ahead += 1;
					}
					const next = lines[ahead];
					if (
						next !== undefined &&
						indentColumns(next) >= 4 &&
						next.trim() !== ""
					) {
						index = ahead;
						continue;
					}
					break;
				}
				if (indentColumns(current) < 4) break;
				index += 1;
			}
			kept.push("");
			continue;
		}
		if (/^( {0,3})>/.test(line)) {
			index += 1;
			while (index < lines.length) {
				const current = lines[index] ?? "";
				if (/^( {0,3})>/.test(current)) {
					index += 1;
					continue;
				}
				if (current.trim() === "") {
					let ahead = index + 1;
					while (ahead < lines.length && (lines[ahead] ?? "").trim() === "") {
						ahead += 1;
					}
					if (ahead < lines.length && /^( {0,3})>/.test(lines[ahead] ?? "")) {
						index = ahead;
						continue;
					}
					break;
				}
				if (openFence(current) !== undefined) break;
				index += 1;
			}
			kept.push("");
			continue;
		}
		kept.push(line);
		index += 1;
	}
	return stripCodeSpans(kept.join("\n"));
};

const stripCodeSpans = (text: string) => {
	let out = "";
	let index = 0;
	while (index < text.length) {
		if (text[index] !== "`") {
			out += text[index];
			index += 1;
			continue;
		}
		let width = 0;
		while (text[index + width] === "`") width += 1;
		let cursor = index + width;
		let closed = false;
		while (cursor < text.length) {
			if (text[cursor] !== "`") {
				cursor += 1;
				continue;
			}
			let run = 0;
			while (text[cursor + run] === "`") run += 1;
			if (run === width) {
				cursor += run;
				closed = true;
				break;
			}
			cursor += run;
		}
		if (!closed) {
			out += text.slice(index, index + width);
			index += width;
			continue;
		}
		out += " ";
		index = cursor;
	}
	return out;
};

const leadingMentions = /^(?:@[A-Za-z0-9][A-Za-z0-9_-]*[ \t]+)+/;
const advanceLine = /^(?:下一步|接下来)[ \t]*[:：][ \t]*(.+)$/;
const embeddedAdvance =
	/(?:^|[\s，,。；;])(?:下一步|接下来)[ \t]*[:：][ \t]*([^\n。！？!?]+)$/;
const setLine = /^(?:眼前这一步|当前焦点)[ \t]*[:：][ \t]*(.+)$/;
const rewriteLine =
	/^把(?:眼前这一步|当前焦点)(?:改成|改为|换成|设为)[ \t]*[:：]?[ \t]*(.+)$/;
const doneLine =
	/^(?:这一步|这步|当前这一步)(?:已经)?(?:做完了|完成了)[。.!！]?$|^(?:完成了这一步|这一步完成)[。.!！]?$/;

const focusText = (raw: string): string | null => {
	const text = raw
		.trim()
		.replace(/[。.!！？?\s]+$/u, "")
		.trim();
	if (text.length < 2 || text.length > contextLimits.text) return null;
	return text;
};

const patchFromLine = (line: string): ContextPatch | null => {
	const bare = line.trim().replace(leadingMentions, "").trim();
	if (bare === "") return null;
	const doneAndNext = bare.match(
		/^(?:这一步|这步|当前这一步)(?:已经)?(?:做完了|完成了)[，,]\s*(?:下一步|接下来)[ \t]*[:：][ \t]*(.+)$/,
	);
	if (doneAndNext?.[1] !== undefined) {
		const focus = focusText(doneAndNext[1]);
		return focus === null ? null : { op: "advance-focus", focus };
	}
	const advanced = bare.match(advanceLine)?.[1];
	if (advanced !== undefined) {
		const focus = focusText(advanced);
		return focus === null ? null : { op: "advance-focus", focus };
	}
	const embedded = bare.match(embeddedAdvance);
	if (embedded?.[1] !== undefined) {
		const focus = focusText(embedded[1]);
		return focus === null ? null : { op: "advance-focus", focus };
	}
	const rewrite = bare.match(rewriteLine) ?? bare.match(setLine);
	if (rewrite?.[1] !== undefined) {
		const value = focusText(rewrite[1]);
		return value === null ? null : { op: "set", field: "focus", value };
	}
	if (doneLine.test(bare)) return { op: "complete-focus" };
	return null;
};

export const agreementPatchesIn = (body: string): ContextPatch[] => {
	const patches: ContextPatch[] = [];
	for (const line of visibleText(body).split("\n")) {
		if (patches.length >= contextLimits.patches) break;
		const patch = patchFromLine(line);
		if (patch !== null) patches.push(patch);
	}
	return patches;
};
