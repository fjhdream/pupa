import { z } from "zod";
import { readTerminalFence } from "./fence.ts";
import { CheckId } from "./ids.ts";

// A check is one machine-decidable statement of what finishing this delivery
// means. Across 180 lab deliveries the median failed delivery missed a single
// named criterion out of twenty, and one criterion sank all 18 deliveries of
// one task under every coordination shape, because "done" was only ever
// decided by a human reading the whole deliverable.
export const checkLimits = {
	title: 100,
	command: 300,
	// What one room holds, so the list stays readable.
	perRoom: 20,
	// What one reply proposes.
	perReply: 5,
} as const;

export const CheckDraft = z.object({
	// One line a human can agree or disagree with, in the room's language.
	title: z.string().trim().min(1).max(checkLimits.title),
	// The command that decides it, read as the agent's own claim about how it
	// would be decided. Stored and shown; running it is a later step.
	command: z.string().trim().min(1).max(checkLimits.command),
});
export type CheckDraft = z.infer<typeof CheckDraft>;

export const ProposedCheck = CheckDraft.extend({ id: CheckId });
export type ProposedCheck = z.infer<typeof ProposedCheck>;

const Payload = z.object({
	checks: z.array(CheckDraft).min(1).max(checkLimits.perReply),
});

export interface CheckProposal {
	// The reply without the fence.
	body: string;
	checks: CheckDraft[];
}

// The checks a fence body names, each title once, or undefined.
function draftsIn(json: string): CheckDraft[] | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(json.trim());
	} catch {
		return undefined;
	}
	const result = Payload.safeParse(parsed);
	if (!result.success) return undefined;
	const seen = new Set<string>();
	const checks = result.data.checks.filter((check) => {
		const key = check.title.toLowerCase();
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
	return checks.length === 0 ? undefined : checks;
}

// Whether a fence body proposes checks. The runtime uses this to see a check
// fence as trailing control, so a pupa-sync fence before it still counts as
// terminal.
export function isCheckPayload(json: string): boolean {
	return draftsIn(json) !== undefined;
}

// The checks a reply proposes. An agent proposes; only a human freezes one,
// so a proposal changes nothing on its own.
export function readCheckProposal(reply: string): CheckProposal {
	const fence = readTerminalFence(reply, "pupa-check");
	if (fence === undefined) return { body: reply, checks: [] };
	const checks = draftsIn(fence.json);
	return checks === undefined
		? { body: reply, checks: [] }
		: { body: fence.body, checks };
}
