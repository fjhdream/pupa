import { applyContext } from "./context.ts";
import type { TimelineEvent } from "./events.ts";
import type { CheckId } from "./ids.ts";
import { isCommandEvent, reduceCommands } from "./room-commands.ts";
import { reduceEditions } from "./room-editions.ts";
import { isRunEvent, reduceRuns } from "./room-runs.ts";
import type {
	RoomCheck,
	RoomState,
	RoomWorkspaceState,
	TimelineItem,
} from "./room-types.ts";

type EventOf<Kind extends TimelineEvent["kind"]> = Extract<
	TimelineEvent,
	{ kind: Kind }
>;

function withItem(state: RoomState, item: TimelineItem): Partial<RoomState> {
	return { items: [...state.items, item] };
}

function joinRoom(
	state: RoomState,
	{ member, seq, at }: EventOf<"member.joined">,
): Partial<RoomState> {
	const workspace =
		member.kind === "agent" ? member.agent.workspace : undefined;
	return {
		...withItem(state, { kind: "joined", seq, at, memberId: member.id }),
		members: [...state.members, member],
		...(workspace === undefined
			? {}
			: {
					workspaces: new Map(state.workspaces).set(workspace.id, {
						...workspace,
						memberId: member.id,
						remoteRevision: 0,
						lastSyncedAt: null,
						lastSyncError: null,
					}),
				}),
	};
}

function proposeChecks(
	state: RoomState,
	{ checks: proposed, proposedBy, seq, at }: EventOf<"check.proposed">,
): Partial<RoomState> {
	const checks = new Map(state.checks);
	for (const check of proposed) {
		checks.set(check.id, { ...check, proposedBy, proposedAt: at });
	}
	return {
		...withItem(state, {
			kind: "check",
			seq,
			at,
			checkIds: proposed.map((check) => check.id),
		}),
		checks,
	};
}

function withCheck(
	state: RoomState,
	checkId: CheckId,
	change: Partial<RoomCheck>,
): Partial<RoomState> {
	const check = state.checks.get(checkId);
	return check === undefined
		? {}
		: { checks: new Map(state.checks).set(checkId, { ...check, ...change }) };
}

function updateWorkspace(
	state: RoomState,
	event: EventOf<"workspace.updated">,
): Partial<RoomState> {
	const existing = state.workspaces.get(event.workspaceId);
	const lastSyncError =
		event.lastSyncError !== undefined
			? event.lastSyncError
			: event.lastSyncedAt !== undefined && event.lastSyncedAt !== null
				? null
				: (existing?.lastSyncError ?? null);
	const updated: RoomWorkspaceState | undefined =
		existing !== undefined
			? {
					...existing,
					backing: event.backing ?? existing.backing,
					syncMode: event.syncMode,
					remoteRevision: event.remoteRevision ?? existing.remoteRevision,
					lastSyncedAt:
						event.lastSyncedAt === undefined
							? existing.lastSyncedAt
							: event.lastSyncedAt,
					lastSyncError,
				}
			: event.backing !== undefined
				? {
						id: event.workspaceId,
						memberId: event.memberId,
						backing: event.backing,
						syncMode: event.syncMode,
						remoteRevision: event.remoteRevision ?? 0,
						lastSyncedAt: event.lastSyncedAt ?? null,
						lastSyncError,
					}
				: undefined;
	return updated === undefined
		? {}
		: {
				workspaces: new Map(state.workspaces).set(event.workspaceId, updated),
			};
}

function changesOf(state: RoomState, event: TimelineEvent): Partial<RoomState> {
	if (isRunEvent(event)) return reduceRuns(state, event);
	if (isCommandEvent(event)) return { commands: reduceCommands(state, event) };
	const { seq, at } = event;
	switch (event.kind) {
		case "member.joined":
			return joinRoom(state, event);
		case "message.posted":
			return withItem(state, {
				kind: "message",
				seq,
				at,
				message: event.message,
			});
		case "recovery.failed":
			return withItem(state, {
				kind: "recovery",
				seq,
				at,
				machineId: event.machineId,
				machineName: event.machineName,
				runIds: event.runIds,
				cause: event.cause,
			});
		case "context.patched": {
			const applied = applyContext(state.context, event.patches);
			return applied.ok ? { context: applied.context } : {};
		}
		case "check.proposed":
			return proposeChecks(state, event);
		case "check.decided":
			return withCheck(state, event.checkId, {
				decision: {
					by: event.by,
					at,
					agreed: event.agreed,
					...(event.authorizesRun === undefined
						? {}
						: { authorizesRun: event.authorizesRun }),
				},
			});
		case "check.ran":
			return withCheck(state, event.checkId, {
				lastRun: { ...event.outcome, runId: event.runId, at },
			});
		case "workspace.updated":
			return updateWorkspace(state, event);
		case "artifact.published":
		case "artifact.accepted":
		case "delivery.review_requested":
		case "edition.finalized":
		case "delivery.reopened":
			return reduceEditions(state, event);
		default: {
			const _exhaustive: never = event;
			return _exhaustive;
		}
	}
}

export function reduceRoom(state: RoomState, event: TimelineEvent): RoomState {
	return event.seq <= state.lastSeq
		? state
		: { ...state, lastSeq: event.seq, ...changesOf(state, event) };
}
