import { z } from "zod";
import type { Member } from "./events.ts";
import { readTerminalFence } from "./fence.ts";
import type { MemberId } from "./ids.ts";

// An agent hands the delivery to one other agent by ending its reply with a
// ```pupa-handoff fence. An @handle written in prose never starts a run: in
// 477 recorded agent replies only one prose @handle asked another agent for
// work, while a lead describing its plan names agents it is not calling.
export const handoffLimits = {
	// How far a chain may run from the human message that started it. That
	// message is hop 1, so the cap allows three agent-to-agent handoffs.
	hopCap: 4,
	// One target per fence. A reply that needs two agents is two deliveries,
	// and a single target keeps the worst case at hopCap runs per message.
	targets: 1,
} as const;

const Payload = z.object({ to: z.string().min(1).max(64) });

function handleIn(json: string): string | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(json.trim());
	} catch {
		return undefined;
	}
	const result = Payload.safeParse(parsed);
	return result.success
		? result.data.to.replace(/^@/, "").toLowerCase()
		: undefined;
}

// Whether a fence body names a handoff target. The runtime uses this to see
// a handoff fence as trailing control, so a pupa-sync fence before it still
// counts as terminal.
export function isHandoffPayload(json: string): boolean {
	return handleIn(json) !== undefined;
}

export interface HandoffFence {
	// The handle the fence names, lower-cased and without its @.
	handle: string;
	// The reply without the fence, for the room to show.
	body: string;
}

// The handoff a reply ends with, or undefined. The fence must close and must
// be the last thing in the reply, so a fence quoted mid-reply as an example
// hands nothing over.
export function readHandoffFence(reply: string): HandoffFence | undefined {
	const fence = readTerminalFence(reply, "pupa-handoff");
	if (fence === undefined) return undefined;
	const handle = handleIn(fence.json);
	return handle === undefined ? undefined : { handle, body: fence.body };
}

// The handle a reply hands the delivery to, or undefined.
export function readHandoffHandle(reply: string): string | undefined {
	return readHandoffFence(reply)?.handle;
}

// The agent a handle hands the delivery to. Undefined unless the handle names
// another agent of this room; an agent cannot hand work to itself or to a
// human.
export function resolveHandoff(
	handle: string,
	members: readonly Member[],
	from: MemberId,
): { to: MemberId } | undefined {
	const target = members.find(
		(member) => member.handle === handle && member.kind === "agent",
	);
	return target === undefined || target.id === from
		? undefined
		: { to: target.id };
}

// The agent this reply hands the delivery to, fence and resolution together.
export function readHandoff(
	reply: string,
	members: readonly Member[],
	from: MemberId,
): { to: MemberId } | undefined {
	const handle = readHandoffHandle(reply);
	return handle === undefined
		? undefined
		: resolveHandoff(handle, members, from);
}
