import { checkLimits } from "../../../../packages/contract/src/checks.ts";
import type {
	RoomCheck,
	RoomState,
} from "../../../../packages/contract/src/room.ts";

// What the room has agreed this delivery must satisfy, and how to propose
// more. A check decides itself, so the agent sees the bar it is judged by
// instead of guessing from prose.
// What the room last saw this check do, so the agent reads the same result
// the person reads.
function lastRunLabel(check: RoomCheck): string {
	const last = check.lastRun;
	if (last === undefined) return " — not run yet";
	return last.status === "passed"
		? " — passed on the last run"
		: ` — failed on the last run (exit ${String(last.exitCode)})`;
}

// A failing command says why on its last lines, so keep both ends of what it
// printed. The excerpt is already bounded, this only bounds the line count.
function indent(text: string): string {
	const lines = text.split("\n");
	const kept =
		lines.length <= 24
			? lines
			: [
					...lines.slice(0, 6),
					`… ${String(lines.length - 24)} more lines …`,
					...lines.slice(-18),
				];
	return kept.map((line) => `  ${line}`).join("\n");
}

export function checkGuidance(state: RoomState): string[] {
	const agreed = [...state.checks.values()].filter(
		(check) => check.decision?.agreed === true,
	);
	const run = agreed.filter((check) => check.decision?.authorizesRun === true);
	const lines: string[] = [];
	if (agreed.length > 0) {
		lines.push(
			[
				`This delivery is judged by ${agreed.length} check(s) a person has agreed to. Pupa runs ${run.length} of them in your workspace after your turn and shows the result in the room, so claiming a check passed does not make it pass. A check Pupa does not run is still the bar; verify it yourself and say how.`,
				...agreed.map(
					(check) =>
						`- ${check.title} (${check.command})${check.decision?.authorizesRun === true ? lastRunLabel(check) : " — the room shows this one, Pupa does not run it"}`,
				),
			].join("\n"),
		);
	}
	const failing = run.filter((check) => check.lastRun?.status === "failed");
	if (failing.length > 0) {
		lines.push(
			[
				`${failing.length} agreed check(s) failed on the last run. Fix the work so they pass, and do not change what a check means: only a person can.`,
				...failing.map((check) =>
					[
						`- ${check.title} (${check.command})`,
						indent(check.lastRun?.excerpt ?? ""),
					]
						.filter((part) => part !== "")
						.join("\n"),
				),
			].join("\n"),
		);
	}
	if (state.checks.size < checkLimits.perRoom) {
		lines.push(
			`Before doing the work, say what finishing it means: put one \`\`\`pupa-check fence in your reply, as close to the end as you can, containing JSON {"checks":[{"title":"...","command":"..."}]}, at most ${checkLimits.perReply}. Each check is one thing a command decides, so give the command you would run and a title the person can agree with. Only a person in this room agrees to a check, and proposing one runs nothing.`,
		);
	}
	return lines;
}
