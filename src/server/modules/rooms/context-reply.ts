import { z } from "zod";
import {
	ContextPatch,
	contextLimits,
} from "../../../../packages/contract/src/context.ts";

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
