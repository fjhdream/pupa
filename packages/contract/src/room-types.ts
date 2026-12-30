import type { CheckOutcome, ProposedCheck } from "./checks.ts";
import { emptyContext, type SharedContext } from "./context.ts";
import type {
	EditionSnapshot,
	Member,
	Message,
	RunOutcome,
	RunStep,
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
	WorkspaceId,
} from "./ids.ts";
import type { RoomCommand } from "./owner-commands.ts";
import type { Thinking } from "./thinking.ts";
import type {
	AcceptanceStrategy,
	AgentWorkspace,
	ArtifactName,
	MessageSyncOverride,
	RoomArtifact,
	UnpushedWork,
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

export interface Run {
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
}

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

export interface AcceptedArtifact {
	artifactId: ArtifactId;
	lineageKey: ArtifactName;
	acceptedBy: MemberId;
	acceptedAt: string;
	strategy: AcceptanceStrategy;
	note?: string;
}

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

export interface RoomState {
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
}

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
