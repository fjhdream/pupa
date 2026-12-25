import { type EventBody, Handle } from "@pupa/contract/events.ts";
import { newId } from "@pupa/contract/ids.ts";
import { defaultClaudePermissions } from "@pupa/contract/permissions.ts";
import { emptyRoom, reduceRoom } from "@pupa/contract/room.ts";
export const owner = {
	id: newId.member(),
	kind: "human" as const,
	handle: Handle.parse("ana"),
	displayName: "Ana",
	userId: newId.user(),
	role: "owner" as const,
};
export const claude = {
	id: newId.member(),
	kind: "agent" as const,
	handle: Handle.parse("claude"),
	displayName: "Claude",
	agent: {
		runner: "claude-code" as const,
		model: "claude-haiku-5-5" as const,
		host: { kind: "server" as const },
		permissions: defaultClaudePermissions,
	},
};
export const reviewer = {
	id: newId.member(),
	kind: "agent" as const,
	handle: Handle.parse("reviewer"),
	displayName: "Reviewer",
	agent: {
		runner: "claude-code" as const,
		model: "claude-sonnet-5-5" as const,
		host: { kind: "server" as const },
		permissions: defaultClaudePermissions,
	},
};
export const scribe = {
	id: newId.member(),
	kind: "agent" as const,
	handle: Handle.parse("scribe"),
	displayName: "Scribe",
	agent: {
		runner: "claude-code" as const,
		model: "claude-haiku-5-5" as const,
		host: { kind: "server" as const },
		permissions: defaultClaudePermissions,
	},
};

export const deliveryId = newId.delivery();

export function at(second: number) {
	return new Date(Date.UTC(2026, 10, 25, 11, 6, second)).toISOString();
}

export function fold(bodies: EventBody[]) {
	return bodies
		.map((body, index) => ({
			deliveryId,
			seq: index + 1,
			at: at(index),
			...body,
		}))
		.reduce(reduceRoom, emptyRoom);
}
