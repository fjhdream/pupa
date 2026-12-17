// The room's fence idioms all end a reply: ```pupa-context, ```pupa-handoff
// and ```pupa-check. A fence that is not the last content of a reply is an
// agent writing about a fence, not asking the room for anything, so only a
// closed fence with nothing but blank lines after it counts.

const fencePattern = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/;

function fenceAt(line: string): RegExpExecArray | undefined {
	return fencePattern.exec(line) ?? undefined;
}

function closes(line: string, marker: string): boolean {
	const found = fenceAt(line);
	return (
		found !== undefined &&
		found[1]?.[0] === marker[0] &&
		(found[1]?.length ?? 0) >= marker.length &&
		(found[2] ?? "").trim() === ""
	);
}

// The last closed fence of this name wherever it sits, with the rest of the
// reply around it kept. A real agent often writes one more sentence after
// the fence, and losing what it asked for because of that sentence costs
// more than reading a fence it only meant to show.
export function readLastFence(
	reply: string,
	name: string,
): TerminalFence | undefined {
	const lines = reply.split("\n");
	let index = 0;
	let found: TerminalFence | undefined;
	while (index < lines.length) {
		const open = fenceAt(lines[index] ?? "");
		if (open === undefined) {
			index += 1;
			continue;
		}
		const marker = open[1] ?? "```";
		let end = index + 1;
		while (end < lines.length && !closes(lines[end] ?? "", marker)) {
			end += 1;
		}
		const closed = end < lines.length;
		if (closed && (open[2] ?? "").trim() === name) {
			const before = lines.slice(0, index).join("\n").trim();
			const after = lines
				.slice(end + 1)
				.join("\n")
				.trim();
			found = {
				json: lines.slice(index + 1, end).join("\n"),
				body:
					before === "" || after === ""
						? `${before}${after}`
						: `${before}\n\n${after}`,
			};
		}
		index = closed ? end + 1 : lines.length;
	}
	return found;
}

export interface TerminalFence {
	// What the fence holds, unparsed.
	json: string;
	// The reply without the fence, for the room to show.
	body: string;
}

// The last fence of this name when it closes and ends the reply. A later
// fence of the same name that does not end the reply hides an earlier one,
// since the agent's last word on it is the one that counts.
export function readTerminalFence(
	reply: string,
	name: string,
): TerminalFence | undefined {
	const lines = reply.split("\n");
	let index = 0;
	let found: TerminalFence | undefined;
	while (index < lines.length) {
		const open = fenceAt(lines[index] ?? "");
		if (open === undefined) {
			index += 1;
			continue;
		}
		const marker = open[1] ?? "```";
		let end = index + 1;
		while (end < lines.length && !closes(lines[end] ?? "", marker)) {
			end += 1;
		}
		const closed = end < lines.length;
		if (closed && (open[2] ?? "").trim() === name) {
			found = lines.slice(end + 1).every((line) => line.trim() === "")
				? {
						json: lines.slice(index + 1, end).join("\n"),
						body: lines.slice(0, index).join("\n").trim(),
					}
				: undefined;
		}
		index = closed ? end + 1 : lines.length;
	}
	return found;
}
