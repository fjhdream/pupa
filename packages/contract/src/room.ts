import type { CheckOutcome, ProposedCheck } from "./checks.ts";
import { applyContext, emptyContext, type SharedContext } from "./context.ts";
import type {
	EditionSnapshot,
	HumanMember,
	Member,
	Message,
	RunOutcome,
	RunStep,
	TimelineEvent,
} from "./events.ts";
import type {
	ArtifactId,
	CheckId,
	EditionId,
	MachineId,
	MemberId,
	MessageId,
	OwnerCommandId,
	RunId,
	UserId,
	WorkspaceId,
} from "./ids.ts";
import {
	awaitsOwner,
	type OwnerCommandStatus,
	type RoomCommand,
	sameCommand,
} from "./owner-commands.ts";
import type { Thinking } from "./thinking.ts";
import {
	type AcceptanceStrategy,
	type AgentWorkspace,
	type ArtifactName,
	type MessageSyncOverride,
	type RoomArtifact,
	type UnpushedWork,
	workspaceSyncFailurePrefix,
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
	// A restarted job can reuse tool call IDs from a previous attempt.
	restartSteps?: readonly number[];
	// One past the highest machine step batch stored from the job the server
	// sent last. A machine numbers each copy of a job's batches from 0.
	nextBatch: number;
	status: RunStatus;
	thinking?: Thinking;
	sync?: MessageSyncOverride;
	// 1 for a run a human triggered, one more than the handing run for a run
	// an agent handed over.
	hop?: number;
	repair?: boolean;
	// The late yes this run was started for.
	continues?: OwnerCommandId;
	unpushed?: UnpushedWork;
};

export type RoomArtifactRecord = RoomArtifact & {
	publishedAt: string;
	seq: number;
};

// A check an agent proposed for this delivery. It counts only once a human
// has agreed to it, and the human's answer is final: an agent that could
// decide its own checks would be grading itself.
export type RoomCheck = ProposedCheck & {
	proposedBy: MemberId;
	proposedAt: string;
	decision?: {
		by: MemberId;
		at: string;
		agreed: boolean;
		authorizesRun?: boolean;
	};
	// The last time the room ran this check, absent until it ran once.
	lastRun?: CheckOutcome & { runId: RunId; at: string };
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
	lastSyncError: string | null;
};

export type DeliveryEditionRecord = EditionSnapshot & {
	finalizedBy: MemberId;
	finalizedAt: string;
	seq: number;
};

export type DeliveryReviewState =
	| { kind: "working" }
	| {
			kind: "review";
			sinceSeq: number;
			requestedBy?: MemberId;
			summary?: string;
	  }
	| { kind: "final"; editionId: EditionId };

export interface MemberContributionCount {
	readonly memberId: MemberId;
	readonly count: number;
}

export interface EditionContributors {
	readonly ownerId: MemberId | null;
	readonly discussedBy: readonly MemberContributionCount[];
	readonly authoredBy: readonly MemberContributionCount[];
	readonly agentRunBy: readonly MemberContributionCount[];
	readonly finalizedBy: MemberId | null;
}

export type TimelineItem =
	| { kind: "joined"; seq: number; at: string; memberId: MemberId }
	| { kind: "message"; seq: number; at: string; message: Message }
	| { kind: "run"; seq: number; at: string; runId: RunId }
	| { kind: "artifact"; seq: number; at: string; artifactId: ArtifactId }
	| {
			kind: "check";
			seq: number;
			at: string;
			checkIds: readonly CheckId[];
	  }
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
	  }
	| { kind: "edition"; seq: number; at: string; editionId: EditionId }
	| {
			kind: "reopened";
			seq: number;
			at: string;
			reopenedBy: MemberId;
			fromEditionId: EditionId;
			reason?: string;
	  };

export type RoomState = {
	lastSeq: number;
	members: readonly Member[];
	items: readonly TimelineItem[];
	runs: ReadonlyMap<RunId, Run>;
	context: SharedContext;
	artifacts: ReadonlyMap<ArtifactId, RoomArtifactRecord>;
	acceptedArtifacts: ReadonlyMap<ArtifactName, AcceptedArtifact>;
	checks: ReadonlyMap<CheckId, RoomCheck>;
	commands: ReadonlyMap<OwnerCommandId, RoomCommand>;
	workspaces: ReadonlyMap<WorkspaceId, RoomWorkspaceState>;
	editions: ReadonlyMap<EditionId, DeliveryEditionRecord>;
	deliveryReview: DeliveryReviewState;
	hasEditionLifecycle: boolean;
};

export const emptyRoom: RoomState = {
	lastSeq: 0,
	members: [],
	items: [],
	runs: new Map(),
	context: emptyContext,
	artifacts: new Map(),
	acceptedArtifacts: new Map(),
	checks: new Map(),
	commands: new Map(),
	workspaces: new Map(),
	editions: new Map(),
	deliveryReview: { kind: "working" },
	hasEditionLifecycle: false,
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

function mapCommands(
	commands: ReadonlyMap<OwnerCommandId, RoomCommand>,
	change: (command: RoomCommand) => RoomCommand,
): Map<OwnerCommandId, RoomCommand> {
	return new Map(
		[...commands].map(([id, command]) => [id, change(command)] as const),
	);
}

function withCommand(
	commands: ReadonlyMap<OwnerCommandId, RoomCommand>,
	commandId: OwnerCommandId,
	change: (command: RoomCommand) => RoomCommand,
): ReadonlyMap<OwnerCommandId, RoomCommand> {
	return mapCommands(commands, (command) =>
		command.id === commandId ? change(command) : command,
	);
}

// A run that ends can no longer wait or use a yes. Its open requests stay
// answerable, except when a person stopped the run.
function statusAfterRun(
	command: RoomCommand,
	outcome: RunOutcome,
): OwnerCommandStatus {
	const { status, claim } = command;
	const stopped = outcome.kind === "cancelled";
	if (awaitsOwner(command)) return { kind: stopped ? "withdrawn" : "parked" };
	return status.kind === "decided" &&
		status.allowed &&
		!stopped &&
		claim === undefined
		? { ...status, late: true }
		: status;
}

// A later run on the same request that is still going or has succeeded, so this
// one needs no retry. Runs that continue different commands share an agent and a
// message, and none of them stands in for another.
export function followUpRun(runs: readonly Run[], run: Run): Run | undefined {
	const later = runs.slice(runs.findIndex(({ id }) => id === run.id) + 1);
	return later.findLast(
		(other) =>
			other.agentId === run.agentId &&
			other.triggerMessageId === run.triggerMessageId &&
			(run.continues === undefined ||
				other.continues === undefined ||
				other.continues === run.continues) &&
			(other.status.kind !== "finished" ||
				other.status.outcome.kind === "succeeded"),
	);
}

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
							lastSyncError: null,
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
								...(event.reran
									? {
											restartSteps: [
												...(run.restartSteps ?? []),
												run.steps.length,
											],
										}
									: {}),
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
		case "run.finished": {
			const run = state.runs.get(event.runId);
			if (run === undefined || run.status.kind === "finished") {
				return next;
			}
			const runs = new Map(state.runs).set(event.runId, {
				...run,
				...(event.unpushed === undefined ? {} : { unpushed: event.unpushed }),
				status: {
					kind: "finished",
					startedAt: startedAtOf(run.status),
					finishedAt: at,
					outcome: event.outcome,
				},
			});
			let workspaces = state.workspaces;
			const workspace = workspaceOfMember(state, run.agentId);
			if (
				workspace !== undefined &&
				event.outcome.kind === "failed" &&
				event.outcome.failure.reason === "agent" &&
				event.outcome.failure.detail.startsWith(workspaceSyncFailurePrefix)
			) {
				workspaces = new Map(state.workspaces).set(workspace.id, {
					...workspace,
					lastSyncError: event.outcome.failure.detail.trim().slice(0, 400),
				});
			}
			return {
				...next,
				runs,
				workspaces,
				commands: mapCommands(state.commands, (command) =>
					command.runId === event.runId
						? { ...command, status: statusAfterRun(command, event.outcome) }
						: command,
				),
			};
		}
		case "command.requested": {
			const run = state.runs.get(event.runId);
			if (run === undefined || state.commands.has(event.command.id)) {
				return next;
			}
			// The same command asked for again takes the place of the open request
			// an earlier attempt left behind.
			const commands = mapCommands(state.commands, (command) =>
				command.status.kind === "parked" &&
				command.agentId === run.agentId &&
				state.runs.get(command.runId)?.triggerMessageId ===
					run.triggerMessageId &&
				sameCommand(command, event.command)
					? { ...command, status: { kind: "withdrawn" } }
					: command,
			);
			return {
				...next,
				commands: commands.set(event.command.id, {
					...event.command,
					runId: run.id,
					agentId: run.agentId,
					ownerId: event.ownerId,
					requestedAt: at,
					status: { kind: "waiting" },
				}),
			};
		}
		case "command.parked":
			return {
				...next,
				commands: withCommand(state.commands, event.commandId, (command) =>
					command.status.kind === "waiting"
						? { ...command, status: { kind: "parked" } }
						: command,
				),
			};
		case "command.decided":
			return {
				...next,
				commands: withCommand(state.commands, event.commandId, (command) =>
					awaitsOwner(command)
						? {
								...command,
								status: {
									kind: "decided",
									allowed: event.allowed,
									by: event.by,
									at,
									late: command.status.kind === "parked",
									...(event.auto === true ? { auto: true as const } : {}),
								},
							}
						: command,
				),
			};
		case "command.claimed":
			return {
				...next,
				commands: withCommand(state.commands, event.commandId, (command) =>
					command.claim === undefined
						? {
								...command,
								claim: { runId: event.runId, claimId: event.claimId },
							}
						: command,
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
				deliveryReview:
					state.deliveryReview.kind === "review"
						? state.deliveryReview
						: { kind: "review", sinceSeq: seq },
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
		case "check.proposed": {
			const checks = new Map(state.checks);
			for (const check of event.checks) {
				checks.set(check.id, {
					...check,
					proposedBy: event.proposedBy,
					proposedAt: at,
				});
			}
			return {
				...next,
				items: [
					...state.items,
					{
						kind: "check",
						seq,
						at,
						checkIds: event.checks.map((check) => check.id),
					},
				],
				checks,
			};
		}
		case "check.decided": {
			const check = state.checks.get(event.checkId);
			if (check === undefined) return next;
			return {
				...next,
				checks: new Map(state.checks).set(event.checkId, {
					...check,
					decision: {
						by: event.by,
						at,
						agreed: event.agreed,
						...(event.authorizesRun === undefined
							? {}
							: { authorizesRun: event.authorizesRun }),
					},
				}),
			};
		}
		case "check.ran": {
			const check = state.checks.get(event.checkId);
			if (check === undefined) return next;
			return {
				...next,
				checks: new Map(state.checks).set(event.checkId, {
					...check,
					lastRun: { ...event.outcome, runId: event.runId, at },
				}),
			};
		}
		case "workspace.updated": {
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
			return {
				...next,
				workspaces:
					updated === undefined
						? state.workspaces
						: new Map(state.workspaces).set(event.workspaceId, updated),
			};
		}
		case "delivery.review_requested":
			return {
				...next,
				hasEditionLifecycle: true,
				deliveryReview:
					state.deliveryReview.kind === "final"
						? state.deliveryReview
						: {
								kind: "review",
								sinceSeq: seq,
								requestedBy: event.requestedBy,
								...(event.summary === undefined
									? {}
									: { summary: event.summary }),
							},
			};
		case "edition.finalized":
			return {
				...next,
				hasEditionLifecycle: true,
				items: [
					...state.items,
					{ kind: "edition", seq, at, editionId: event.edition.id },
				],
				editions: new Map(state.editions).set(event.edition.id, {
					...event.edition,
					finalizedBy: event.finalizedBy,
					finalizedAt: at,
					seq,
				}),
				deliveryReview: { kind: "final", editionId: event.edition.id },
			};
		case "delivery.reopened":
			return {
				...next,
				hasEditionLifecycle: true,
				items: [
					...state.items,
					{
						kind: "reopened",
						seq,
						at,
						reopenedBy: event.reopenedBy,
						fromEditionId: event.fromEditionId,
						...(event.reason === undefined ? {} : { reason: event.reason }),
					},
				],
				deliveryReview: { kind: "review", sinceSeq: seq },
			};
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

export function latestArtifactSeq(state: RoomState): number {
	let max = 0;
	for (const artifact of state.artifacts.values()) {
		if (artifact.seq > max) max = artifact.seq;
	}
	return max;
}

export const workspaceOfMember = (
	state: RoomState,
	memberId: MemberId,
): RoomWorkspaceState | undefined => {
	for (const workspace of state.workspaces.values()) {
		if (workspace.memberId === memberId) return workspace;
	}
	return undefined;
};

export function effectiveReviewStatus(
	state: RoomState,
): "working" | "review" | "final" {
	if (state.hasEditionLifecycle) {
		return state.deliveryReview.kind;
	}
	const latest = latestArtifacts(state);
	if (latest.length === 0) {
		return "working";
	}
	return latest.every(
		(item) =>
			state.acceptedArtifacts.get(item.lineageKey)?.artifactId === item.id,
	)
		? "final"
		: "review";
}

export function orderedEditions(
	state: RoomState,
): readonly DeliveryEditionRecord[] {
	return [...state.editions.values()].sort(
		(a, b) => a.number - b.number || a.seq - b.seq,
	);
}

export function latestEdition(
	state: RoomState,
): DeliveryEditionRecord | undefined {
	return orderedEditions(state).at(-1);
}

function addCount(counts: Map<MemberId, number>, memberId: MemberId): void {
	counts.set(memberId, (counts.get(memberId) ?? 0) + 1);
}

function toSortedCounts(
	counts: ReadonlyMap<MemberId, number>,
): readonly MemberContributionCount[] {
	return [...counts.entries()]
		.map(([memberId, count]) => ({ memberId, count }))
		.sort((a, b) => b.count - a.count);
}

function finalizedByAt(
	state: RoomState,
	upToSeq: number | undefined,
): MemberId | null {
	if (upToSeq === undefined) {
		if (state.deliveryReview.kind !== "final") {
			return null;
		}
		return (
			state.editions.get(state.deliveryReview.editionId)?.finalizedBy ?? null
		);
	}
	let latest: DeliveryEditionRecord | undefined;
	for (const edition of state.editions.values()) {
		if (edition.seq > upToSeq) {
			continue;
		}
		if (latest === undefined || edition.seq > latest.seq) {
			latest = edition;
		}
	}
	if (latest === undefined) {
		return null;
	}
	for (const item of state.items) {
		if (item.seq <= latest.seq || item.seq > upToSeq) {
			continue;
		}
		if (item.kind === "artifact" || item.kind === "reopened") {
			return null;
		}
	}
	return latest.finalizedBy;
}

export function editionContributors(
	state: RoomState,
	upToSeq?: number,
	ownerId?: MemberId,
): EditionContributors {
	const resolvedOwnerId =
		ownerId ??
		state.members.find(
			(member) => member.kind === "human" && member.role === "owner",
		)?.id ??
		null;

	const discussedCounts = new Map<MemberId, number>();
	const messageSeqById = new Map<MessageId, number>();
	const runQueuedSeqById = new Map<RunId, number>();

	for (const item of state.items) {
		if (item.kind === "message") {
			messageSeqById.set(item.message.id, item.seq);
			if (upToSeq === undefined || item.seq <= upToSeq) {
				addCount(discussedCounts, item.message.authorId);
			}
		} else if (item.kind === "run") {
			runQueuedSeqById.set(item.runId, item.seq);
		}
	}

	const authoredCounts = new Map<MemberId, number>();
	const sortedArtifacts = [...state.artifacts.values()].sort(
		(a, b) => a.seq - b.seq,
	);
	for (const artifact of sortedArtifacts) {
		if (upToSeq === undefined || artifact.seq <= upToSeq) {
			addCount(authoredCounts, artifact.createdBy);
		}
	}

	const agentRunCounts = new Map<MemberId, number>();
	for (const run of state.runs.values()) {
		if (
			run.status.kind !== "finished" ||
			run.status.outcome.kind !== "succeeded"
		) {
			continue;
		}
		if (upToSeq !== undefined) {
			const replySeq = messageSeqById.get(run.status.outcome.replyMessageId);
			const queuedSeq = runQueuedSeqById.get(run.id);
			if (replySeq !== undefined) {
				if (replySeq > upToSeq) {
					continue;
				}
				if (queuedSeq !== undefined && queuedSeq > upToSeq) {
					continue;
				}
			} else if (queuedSeq !== undefined && queuedSeq > upToSeq) {
				continue;
			}
		}
		addCount(agentRunCounts, run.agentId);
	}

	return {
		ownerId: resolvedOwnerId,
		discussedBy: toSortedCounts(discussedCounts),
		authoredBy: toSortedCounts(authoredCounts),
		agentRunBy: toSortedCounts(agentRunCounts),
		finalizedBy: finalizedByAt(state, upToSeq),
	};
}
