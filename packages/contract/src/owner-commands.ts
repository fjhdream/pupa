import { z } from "zod";
import type { MemberId, RunId } from "./ids.ts";
import { OwnerCommandId } from "./ids.ts";

// A command an agent may not run itself. The owner of the computer reads this
// text and says yes or no, and the machine program runs exactly this text, once,
// with the owner's own files and logins.
export const ownerCommandLimits = {
	command: 4_000,
	reason: 400,
	cwd: 400,
	perRun: 20,
} as const;

// How long a run stands still for an answer. After it the run goes on and the
// request stays open; a later yes starts a new run.
export const ownerCommandHoldMs = 10 * 60_000;

export const OwnerCommand = z.object({
	id: OwnerCommandId,
	command: z.string().trim().min(1).max(ownerCommandLimits.command),
	reason: z.string().trim().min(1).max(ownerCommandLimits.reason),
	// Relative to the agent's working directory. Absent means that directory.
	cwd: z.string().trim().min(1).max(ownerCommandLimits.cwd).optional(),
});
export type OwnerCommand = z.infer<typeof OwnerCommand>;

export type OwnerCommandStatus =
	// The run stands still for the answer.
	| { kind: "waiting" }
	// The run went on without it. A yes starts a new run.
	| { kind: "parked" }
	// Someone stopped the run, so there is nothing left to decide.
	| { kind: "withdrawn" }
	| {
			kind: "decided";
			allowed: boolean;
			by: MemberId;
			at: string;
			// The run was gone when the answer came, so a yes owes a new run.
			late: boolean;
	  };

export type RoomCommand = OwnerCommand & {
	runId: RunId;
	agentId: MemberId;
	// The member who owns the computer, the only one who may answer.
	ownerId: MemberId;
	requestedAt: string;
	status: OwnerCommandStatus;
	// A late yes is good for one run of the command. This is that run.
	claim?: { runId: RunId; claimId: OwnerCommandId };
};

export function awaitsOwner(command: RoomCommand): boolean {
	return command.status.kind === "waiting" || command.status.kind === "parked";
}

export function sameCommand(
	left: Pick<OwnerCommand, "command" | "cwd">,
	right: Pick<OwnerCommand, "command" | "cwd">,
): boolean {
	return left.command === right.command && left.cwd === right.cwd;
}

// Characters that change what a reader sees without showing themselves:
// controls, zero-width characters, and bidirectional overrides. Line breaks
// and tabs stay, because a page shows those as they are.
const hiddenCharacters =
	/(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u115f\u1160\u3164\uffa0]/gu;

// What a page shows for a command, so nobody approves text they cannot see.
export function visibleCommand(command: string): string {
	return command.replace(
		hiddenCharacters,
		(character) =>
			`\\u{${(character.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}}`,
	);
}
