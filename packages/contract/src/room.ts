import { applyContext, emptyContext, type SharedContext } from "./context.ts";
import type {
	HumanMember,
	Member,
	Message,
	RunOutcome,
	RunStep,
	TimelineEvent,
} from "./events.ts";
import type { MemberId, MessageId, RunId, UserId } from "./ids.ts";

export type RunStatus =
	| { kind: "queued" }
	| { kind: "running"; startedAt: string }
	| {
			kind: "finished";
			startedAt: string | null;
			finishedAt: string;
			outcome: RunOutcome;
	  };

export type Run = {
	id: RunId;
	agentId: MemberId;
	triggerMessageId: MessageId;
	queuedAt: string;
	steps: readonly RunStep[];
	status: RunStatus;
};

export type TimelineItem =
	| { kind: "joined"; seq: number; at: string; memberId: MemberId }
	| { kind: "message"; seq: number; at: string; message: Message }
	| { kind: "run"; seq: number; at: string; runId: RunId };

export type RoomState = {
	lastSeq: number;
	members: readonly Member[];
	items: readonly TimelineItem[];
	runs: ReadonlyMap<RunId, Run>;
	context: SharedContext;
};

export const emptyRoom: RoomState = {
	lastSeq: 0,
	members: [],
	items: [],
	runs: new Map(),
	context: emptyContext,
};

const withRun = (
	runs: ReadonlyMap<RunId, Run>,
	runId: RunId,
	change: (run: Run) => Run,
): ReadonlyMap<RunId, Run> => {
	const run = runs.get(runId);
	if (run === undefined) return runs;
	return new Map(runs).set(runId, change(run));
};

const startedAtOf = (status: RunStatus): string | null => {
	switch (status.kind) {
		case "queued":
			return null;
		case "running":
		case "finished":
			return status.startedAt;
		default: {
			const _exhaustive: never = status;
			return _exhaustive;
		}
	}
};

export const reduceRoom = (
	state: RoomState,
	event: TimelineEvent,
): RoomState => {
	if (event.seq <= state.lastSeq) return state;
	const { seq, at } = event;
	const next = { ...state, lastSeq: seq };
	switch (event.kind) {
		case "member.joined":
			return {
				...next,
				members: [...state.members, event.member],
				items: [
					...state.items,
					{ kind: "joined", seq, at, memberId: event.member.id },
				],
			};
		case "message.posted":
			return {
				...next,
				items: [
					...state.items,
					{ kind: "message", seq, at, message: event.message },
				],
			};
		case "run.queued":
			return {
				...next,
				items: [...state.items, { kind: "run", seq, at, runId: event.run.id }],
				runs: new Map(state.runs).set(event.run.id, {
					...event.run,
					queuedAt: at,
					steps: [],
					status: { kind: "queued" },
				}),
			};
		case "run.started":
			return {
				...next,
				runs: withRun(state.runs, event.runId, (run) => ({
					...run,
					status: { kind: "running", startedAt: at },
				})),
			};
		case "run.progress":
			return {
				...next,
				runs: withRun(state.runs, event.runId, (run) => ({
					...run,
					steps: [...run.steps, event.step],
				})),
			};
		case "run.finished":
			return {
				...next,
				runs: withRun(state.runs, event.runId, (run) => ({
					...run,
					status: {
						kind: "finished",
						startedAt: startedAtOf(run.status),
						finishedAt: at,
						outcome: event.outcome,
					},
				})),
			};
		case "context.patched": {
			const applied = applyContext(state.context, event.patches);
			return {
				...next,
				context: applied.ok ? applied.context : state.context,
			};
		}
		default: {
			const _exhaustive: never = event;
			return _exhaustive;
		}
	}
};

export const humanOf = (
	state: RoomState,
	userId: UserId,
): HumanMember | undefined =>
	state.members.find(
		(member): member is HumanMember =>
			member.kind === "human" && member.userId === userId,
	);

export type InvitePermission =
	| { kind: "allowed" }
	| { kind: "admin-only"; isOwner: boolean }
	| { kind: "owner-only" };

const hasServerAgent = (state: RoomState) =>
	state.members.some(
		(member) => member.kind === "agent" && member.agent.host.kind === "server",
	);

// The server enforces this rule. The page calls the same function to decide
// whether to show the invite button.
export const invitePermission = (
	state: RoomState,
	caller: { id: UserId; isAdmin: boolean },
): InvitePermission => {
	const isOwner = humanOf(state, caller.id)?.role === "owner";
	if (hasServerAgent(state)) {
		return caller.isAdmin
			? { kind: "allowed" }
			: { kind: "admin-only", isOwner };
	}
	return isOwner ? { kind: "allowed" } : { kind: "owner-only" };
};
