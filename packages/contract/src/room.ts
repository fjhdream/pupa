import { applyContext, emptyContext, type SharedContext } from "./context.ts";
import type {
	HumanMember,
	Member,
	Message,
	RunOutcome,
	RunStep,
	TimelineEvent,
} from "./events.ts";
import type {
	ArtifactId,
	MachineId,
	MemberId,
	MessageId,
	RunId,
	UserId,
	WorkspaceId,
} from "./ids.ts";
import type { Thinking } from "./thinking.ts";
import type {
	AcceptanceStrategy,
	AgentWorkspace,
	ArtifactName,
	MessageSyncOverride,
	RoomArtifact,
} from "./workspaces.ts";

export type RunStatus =
	| { kind: "queued" }
	| { kind: "running"; startedAt: string; resumedAt?: string }
	| {
			kind: "waiting";
			startedAt: string | null;
			since: string;
			deadline: string;
	  }
	| { kind: "recovering"; startedAt: string | null; since: string }
	| {
			kind: "finished";
			startedAt: string | null;
			finishedAt: string;
			outcome: RunOutcome;
	  };

export const resumeNote = (interruptedMs: number, reran: boolean): string => {
	const seconds = Math.max(1, Math.round(interruptedMs / 1000));
	return reran
		? `连接中断 ${seconds} 秒，已从头重新运行。上次做过的修改可能会再做一遍。`
		: `连接中断 ${seconds} 秒，已恢复。`;
};

export type Run = {
	id: RunId;
	agentId: MemberId;
	triggerMessageId: MessageId;
	queuedAt: string;
	steps: readonly RunStep[];
	// One past the highest machine step batch stored from the job the server
	// sent last. A machine numbers each copy of a job's batches from 0.
	nextBatch: number;
	status: RunStatus;
	thinking?: Thinking;
	sync?: MessageSyncOverride;
};

export type RoomArtifactRecord = RoomArtifact & {
	publishedAt: string;
	seq: number;
};

export type AcceptedArtifact = {
	artifactId: ArtifactId;
	lineageKey: ArtifactName;
	acceptedBy: MemberId;
	acceptedAt: string;
	strategy: AcceptanceStrategy;
	note?: string;
};

export type RoomWorkspaceState = AgentWorkspace & {
	memberId: MemberId;
	remoteRevision: number;
	lastSyncedAt: string | null;
};

export type TimelineItem =
	| { kind: "joined"; seq: number; at: string; memberId: MemberId }
	| { kind: "message"; seq: number; at: string; message: Message }
	| { kind: "run"; seq: number; at: string; runId: RunId }
	| { kind: "artifact"; seq: number; at: string; artifactId: ArtifactId }
	| {
			kind: "acceptance";
			seq: number;
			at: string;
			artifactId: ArtifactId;
			acceptedBy: MemberId;
			previousId: ArtifactId | null;
	  }
	| {
			kind: "recovery";
			seq: number;
			at: string;
			machineId: MachineId;
			machineName: string;
			runIds: readonly RunId[];
			cause: "timeout" | "revoked";
	  };

export type RoomState = {
	lastSeq: number;
	members: readonly Member[];
	items: readonly TimelineItem[];
	runs: ReadonlyMap<RunId, Run>;
	context: SharedContext;
	artifacts: ReadonlyMap<ArtifactId, RoomArtifactRecord>;
	acceptedArtifacts: ReadonlyMap<ArtifactName, AcceptedArtifact>;
	workspaces: ReadonlyMap<WorkspaceId, RoomWorkspaceState>;
};

export const emptyRoom: RoomState = {
	lastSeq: 0,
	members: [],
	items: [],
	runs: new Map(),
	context: emptyContext,
	artifacts: new Map(),
	acceptedArtifacts: new Map(),
	workspaces: new Map(),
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
		case "waiting":
		case "recovering":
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
		case "member.joined": {
			const workspaces =
				event.member.kind === "agent" &&
				event.member.agent.workspace !== undefined
					? new Map(state.workspaces).set(event.member.agent.workspace.id, {
							...event.member.agent.workspace,
							memberId: event.member.id,
							remoteRevision: 0,
							lastSyncedAt: null,
						})
					: state.workspaces;
			return {
				...next,
				members: [...state.members, event.member],
				items: [
					...state.items,
					{ kind: "joined", seq, at, memberId: event.member.id },
				],
				workspaces,
			};
		}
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
					nextBatch: 0,
					status: { kind: "queued" },
				}),
			};
		case "run.started":
			return {
				...next,
				runs: withRun(state.runs, event.runId, (run) =>
					run.status.kind === "finished"
						? run
						: {
								...run,
								status: { kind: "running", startedAt: at },
							},
				),
			};
		case "run.waiting":
			return {
				...next,
				runs: withRun(state.runs, event.runId, (run) =>
					run.status.kind === "finished"
						? run
						: {
								...run,
								status: {
									kind: "waiting",
									startedAt: startedAtOf(run.status),
									since: event.since,
									deadline: event.deadline,
								},
							},
				),
			};
		case "run.recovering":
			return {
				...next,
				runs: withRun(state.runs, event.runId, (run) =>
					run.status.kind === "finished"
						? run
						: {
								...run,
								status: {
									kind: "recovering",
									startedAt: startedAtOf(run.status),
									since:
										run.status.kind === "waiting" ||
										run.status.kind === "recovering"
											? run.status.since
											: at,
								},
							},
				),
			};
		case "run.resumed":
			return {
				...next,
				runs: withRun(state.runs, event.runId, (run) =>
					run.status.kind === "finished"
						? run
						: {
								...run,
								steps: [
									...run.steps,
									{
										kind: "note",
										text: resumeNote(event.interruptedMs, event.reran),
									},
								],
								nextBatch: event.reran ? 0 : run.nextBatch,
								status: {
									kind: "running",
									startedAt: startedAtOf(run.status) ?? at,
									resumedAt: at,
								},
							},
				),
			};
		case "run.progress":
			return {
				...next,
				runs: withRun(state.runs, event.runId, (run) => ({
					...run,
					steps: [...run.steps, event.step],
					nextBatch:
						event.batch === undefined
							? run.nextBatch
							: Math.max(run.nextBatch, event.batch + 1),
					status:
						run.status.kind === "running"
							? { kind: "running", startedAt: run.status.startedAt }
							: run.status,
				})),
			};
		case "run.finished":
			return {
				...next,
				runs: withRun(state.runs, event.runId, (run) =>
					run.status.kind === "finished"
						? run
						: {
								...run,
								status: {
									kind: "finished",
									startedAt: startedAtOf(run.status),
									finishedAt: at,
									outcome: event.outcome,
								},
							},
				),
			};
		case "recovery.failed":
			return {
				...next,
				items: [
					...state.items,
					{
						kind: "recovery",
						seq,
						at,
						machineId: event.machineId,
						machineName: event.machineName,
						runIds: event.runIds,
						cause: event.cause,
					},
				],
			};
		case "context.patched": {
			const applied = applyContext(state.context, event.patches);
			return {
				...next,
				context: applied.ok ? applied.context : state.context,
			};
		}
		case "artifact.published":
			return {
				...next,
				items: [
					...state.items,
					{ kind: "artifact", seq, at, artifactId: event.artifact.id },
				],
				artifacts: new Map(state.artifacts).set(event.artifact.id, {
					...event.artifact,
					publishedAt: at,
					seq,
				}),
			};
		case "artifact.accepted":
			return {
				...next,
				items: [
					...state.items,
					{
						kind: "acceptance",
						seq,
						at,
						artifactId: event.artifactId,
						acceptedBy: event.acceptedBy,
						previousId:
							state.acceptedArtifacts.get(event.lineageKey)?.artifactId ?? null,
					},
				],
				acceptedArtifacts: new Map(state.acceptedArtifacts).set(
					event.lineageKey,
					{
						artifactId: event.artifactId,
						lineageKey: event.lineageKey,
						acceptedBy: event.acceptedBy,
						acceptedAt: at,
						strategy: event.strategy,
						...(event.note === undefined ? {} : { note: event.note }),
					},
				),
			};
		case "workspace.updated": {
			const existing = state.workspaces.get(event.workspaceId);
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
						}
					: event.backing !== undefined
						? {
								id: event.workspaceId,
								memberId: event.memberId,
								backing: event.backing,
								syncMode: event.syncMode,
								remoteRevision: event.remoteRevision ?? 0,
								lastSyncedAt: event.lastSyncedAt ?? null,
							}
						: undefined;
			return {
				...next,
				workspaces:
					updated === undefined
						? state.workspaces
						: new Map(state.workspaces).set(event.workspaceId, updated),
			};
		}
		default: {
			const _exhaustive: never = event;
			return _exhaustive;
		}
	}
};

const clockOf = (
	run: Run,
): { started: string | null; finished: string | null } => {
	switch (run.status.kind) {
		case "queued":
			return { started: null, finished: null };
		case "running":
			return { started: run.status.startedAt, finished: null };
		case "waiting":
		case "recovering":
			return { started: run.status.startedAt, finished: null };
		case "finished":
			return {
				started: run.status.startedAt,
				finished: run.status.finishedAt,
			};
		default: {
			const _exhaustive: never = run.status;
			return _exhaustive;
		}
	}
};

// Steps already stored when `asker` started. The prompt is built from the room
// at that moment, and a later reader uses the same clocks to recover the set.
// A finish timestamp equal to the start counts as already over: one append
// shares one clock, so an earlier append is an earlier or equal clock.
export const runsReadBy = (state: RoomState, asker: Run): readonly Run[] => {
	const at = clockOf(asker).started;
	if (at === null) return [];
	const visible: Run[] = [];
	for (const run of state.runs.values()) {
		if (run.id === asker.id || run.agentId === asker.agentId) continue;
		const clock = clockOf(run);
		if (clock.started === null || clock.started > at) continue;
		if (clock.finished !== null && clock.finished <= at) continue;
		visible.push(run);
	}
	return visible;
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
	caller: { id: UserId; mayRunServerAgents: boolean },
): InvitePermission => {
	const isOwner = humanOf(state, caller.id)?.role === "owner";
	if (hasServerAgent(state)) {
		return caller.mayRunServerAgents
			? { kind: "allowed" }
			: { kind: "admin-only", isOwner };
	}
	return isOwner ? { kind: "allowed" } : { kind: "owner-only" };
};

export const latestArtifacts = (
	state: RoomState,
): readonly RoomArtifactRecord[] => {
	const byLineage = new Map<ArtifactName, RoomArtifactRecord>();
	for (const artifact of state.artifacts.values()) {
		const previous = byLineage.get(artifact.lineageKey);
		if (
			previous === undefined ||
			artifact.version > previous.version ||
			(artifact.version === previous.version && artifact.seq > previous.seq)
		) {
			byLineage.set(artifact.lineageKey, artifact);
		}
	}
	return [...byLineage.values()].sort((a, b) => a.seq - b.seq);
};

export const workspaceOfMember = (
	state: RoomState,
	memberId: MemberId,
): RoomWorkspaceState | undefined => {
	for (const workspace of state.workspaces.values()) {
		if (workspace.memberId === memberId) return workspace;
	}
	return undefined;
};
