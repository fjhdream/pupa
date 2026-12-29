import { isCheckPayload } from "../../packages/contract/src/checks.ts";
import { isHandoffPayload } from "../../packages/contract/src/handoff.ts";
import {
	DeliverableDirective,
	WorkspaceSyncDirective,
} from "../../packages/contract/src/workspaces.ts";

function stripCr(line: string) {
	return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function openFence(line: string) {
	const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(stripCr(line));
	if (match === null) return undefined;
	const marker = match[2] ?? "";
	const info = match[3] ?? "";
	if (marker.startsWith("`") && info.includes("`")) return undefined;
	return marker;
}

function fenceInfo(line: string, marker: string) {
	const plain = stripCr(line);
	return plain.slice(plain.indexOf(marker) + marker.length).trim();
}

function closesFence(line: string, marker: string) {
	const char = marker[0] ?? "";
	return new RegExp(`^ {0,3}${char}{${marker.length},}[ \\t]*$`).test(
		stripCr(line),
	);
}

function readFence(lines: readonly string[], start: number, marker: string) {
	let index = start + 1;
	while (index < lines.length && !closesFence(lines[index] ?? "", marker)) {
		index += 1;
	}
	const closed = index < lines.length;
	return { closed, end: closed ? index + 1 : lines.length };
}

const deliverableDirectiveKeys = new Set(
	Object.keys(DeliverableDirective.shape),
);

function isDeliverableDirective(json: string): boolean {
	let parsed: unknown;
	try {
		parsed = JSON.parse(json.trim());
	} catch {
		return false;
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		return false;
	}
	const keys = Object.keys(parsed);
	if (
		keys.length === 0 ||
		!keys.every((key) => deliverableDirectiveKeys.has(key))
	) {
		return false;
	}
	return DeliverableDirective.safeParse(parsed).success;
}

function isTrailingControl(lines: readonly string[], start: number): boolean {
	let index = start;
	while (index < lines.length) {
		const line = lines[index] ?? "";
		if (line.trim() === "") {
			index += 1;
			continue;
		}
		const marker = openFence(line);
		if (marker !== "```") return false;
		const info = fenceInfo(line, marker);
		const block = readFence(lines, index, marker);
		if (!block.closed) return false;
		if (info.startsWith("pupa-context")) {
			index = block.end;
			continue;
		}
		if (
			info === "pupa-deliverable" &&
			isDeliverableDirective(lines.slice(index + 1, block.end - 1).join("\n"))
		) {
			index = block.end;
			continue;
		}
		if (
			info === "pupa-handoff" &&
			isHandoffPayload(lines.slice(index + 1, block.end - 1).join("\n"))
		) {
			index = block.end;
			continue;
		}
		if (
			info === "pupa-check" &&
			isCheckPayload(lines.slice(index + 1, block.end - 1).join("\n"))
		) {
			index = block.end;
			continue;
		}
		return false;
	}
	return true;
}

const syncDirectiveKeys = new Set(Object.keys(WorkspaceSyncDirective.shape));

function syncDirectiveOf(json: string): WorkspaceSyncDirective | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(json.trim());
	} catch {
		return undefined;
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		return undefined;
	}
	if (!Object.keys(parsed).every((key) => syncDirectiveKeys.has(key))) {
		return undefined;
	}
	const result = WorkspaceSyncDirective.safeParse(parsed);
	return result.success ? result.data : undefined;
}

export function parseSyncDirective(reply: string): {
	text: string;
	directive: WorkspaceSyncDirective | null;
} {
	const lines = reply.split("\n");
	const kept: string[] = [];
	let directive: WorkspaceSyncDirective | null = null;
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
		const info = fenceInfo(line, marker);
		const found =
			marker === "```" && info === "pupa-sync" && block.closed
				? syncDirectiveOf(lines.slice(index + 1, block.end - 1).join("\n"))
				: undefined;
		if (found !== undefined && isTrailingControl(lines, block.end)) {
			directive = found;
			removed = true;
			index = block.end;
			if (
				kept.at(-1)?.trim() === "" &&
				index < lines.length &&
				(lines[index] ?? "").trim() === ""
			) {
				index += 1;
			}
			continue;
		}
		kept.push(...lines.slice(index, block.end));
		index = block.end;
	}
	return {
		text: removed ? kept.join("\n").trim() : reply,
		directive,
	};
}
