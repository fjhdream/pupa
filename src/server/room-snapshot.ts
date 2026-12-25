import { z } from "zod";
import {
	CheckOutcome,
	ProposedCheck,
} from "../../packages/contract/src/checks.ts";
import {
	ContextPatch,
	emptyContext,
	type SharedContext,
} from "../../packages/contract/src/context.ts";
import {
	EditionSnapshot,
	Member,
	Message,
	RunOutcome,
	RunStep,
} from "../../packages/contract/src/events.ts";
import {
	ArtifactId,
	CheckId,
	EditionId,
	MachineId,
	MemberId,
	MessageId,
	OwnerCommandId,
	RunId,
	WorkspaceId,
} from "../../packages/contract/src/ids.ts";
import {
	OwnerCommand,
	type RoomCommand,
} from "../../packages/contract/src/owner-commands.ts";
import type {
	AcceptedArtifact,
	DeliveryEditionRecord,
	DeliveryReviewState,
	RoomArtifactRecord,
	RoomCheck,
	RoomState,
	RoomWorkspaceState,
	Run,
	RunStatus,
	TimelineItem,
} from "../../packages/contract/src/room.ts";
import { Thinking } from "../../packages/contract/src/thinking.ts";
import {
	AcceptanceStrategy,
	AgentWorkspace,
	ArtifactName,
	MessageSyncOverride,
	RoomArtifact,
	UnpushedWork,
} from "../../packages/contract/src/workspaces.ts";

const SharedContextSnapshot = z.object({
	goal: z.string(),
	focus: z.string(),
	summary: z.string(),
	constraints: z.array(z.string()),
	decisions: z.array(z.string()),
	openQuestions: z.array(z.string()),
});

const RunStatusSnapshot: z.ZodType<RunStatus> = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("queued") }),
	z.object({
		kind: z.literal("running"),
		startedAt: z.string(),
		resumedAt: z.string().optional(),
	}),
	z.object({
		kind: z.literal("waiting"),
		startedAt: z.string().nullable(),
		since: z.string(),
		deadline: z.string(),
	}),
	z.object({
		kind: z.literal("recovering"),
		startedAt: z.string().nullable(),
		since: z.string(),
	}),
	z.object({
		kind: z.literal("finished"),
		startedAt: z.string().nullable(),
		finishedAt: z.string(),
		outcome: RunOutcome,
	}),
]);

const RunSnapshot: z.ZodType<Run> = z.object({
	id: RunId,
	agentId: MemberId,
	triggerMessageId: MessageId,
	queuedAt: z.string(),
	steps: z.array(RunStep),
	restartSteps: z.array(z.number().int().nonnegative()).optional(),
	nextBatch: z.number().int().nonnegative(),
	hop: z.number().int().min(1).optional(),
	repair: z.boolean().optional(),
	status: RunStatusSnapshot,
	thinking: Thinking.optional(),
	sync: MessageSyncOverride.optional(),
	continues: OwnerCommandId.optional(),
	unpushed: UnpushedWork.optional(),
});

const TimelineItemSnapshot: z.ZodType<TimelineItem> = z.discriminatedUnion(
	"kind",
	[
		z.object({
			kind: z.literal("joined"),
			seq: z.number().int().positive(),
			at: z.string(),
			memberId: MemberId,
		}),
		z.object({
			kind: z.literal("message"),
			seq: z.number().int().positive(),
			at: z.string(),
			message: Message,
		}),
		z.object({
			kind: z.literal("run"),
			seq: z.number().int().positive(),
			at: z.string(),
			runId: RunId,
		}),
		z.object({
			kind: z.literal("artifact"),
			seq: z.number().int().positive(),
			at: z.string(),
			artifactId: ArtifactId,
		}),
		z.object({
			kind: z.literal("acceptance"),
			seq: z.number().int().positive(),
			at: z.string(),
			artifactId: ArtifactId,
			acceptedBy: MemberId,
			previousId: ArtifactId.nullable(),
		}),
		z.object({
			kind: z.literal("check"),
			seq: z.number().int().positive(),
			at: z.string(),
			checkIds: z.array(CheckId),
		}),
		z.object({
			kind: z.literal("recovery"),
			seq: z.number().int().positive(),
			at: z.string(),
			machineId: MachineId,
			machineName: z.string(),
			runIds: z.array(RunId),
			cause: z.enum(["timeout", "revoked"]),
		}),
		z.object({
			kind: z.literal("edition"),
			seq: z.number().int().positive(),
			at: z.string(),
			editionId: EditionId,
		}),
		z.object({
			kind: z.literal("reopened"),
			seq: z.number().int().positive(),
			at: z.string(),
			reopenedBy: MemberId,
			fromEditionId: EditionId,
			reason: z.string().trim().max(400).optional(),
		}),
	],
);

const RoomArtifactRecordSnapshot: z.ZodType<RoomArtifactRecord> =
	RoomArtifact.extend({
		publishedAt: z.string(),
		seq: z.number().int().positive(),
	});

const AcceptedArtifactSnapshot: z.ZodType<AcceptedArtifact> = z.object({
	artifactId: ArtifactId,
	lineageKey: ArtifactName,
	acceptedBy: MemberId,
	acceptedAt: z.string(),
	strategy: AcceptanceStrategy,
	note: z.string().trim().max(400).optional(),
});

const RoomCheckSnapshot: z.ZodType<RoomCheck> = ProposedCheck.extend({
	proposedBy: MemberId,
	proposedAt: z.string(),
	decision: z
		.object({
			by: MemberId,
			at: z.string(),
			agreed: z.boolean(),
			authorizesRun: z.boolean().optional(),
		})
		.optional(),
	lastRun: CheckOutcome.extend({ runId: RunId, at: z.string() }).optional(),
});

const RoomCommandSnapshot: z.ZodType<RoomCommand> = OwnerCommand.extend({
	runId: RunId,
	agentId: MemberId,
	ownerId: MemberId,
	requestedAt: z.string(),
	status: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("waiting") }),
		z.object({ kind: z.literal("parked") }),
		z.object({ kind: z.literal("withdrawn") }),
		z.object({
			kind: z.literal("decided"),
			allowed: z.boolean(),
			by: MemberId,
			at: z.string(),
			late: z.boolean(),
		}),
	]),
	claim: z.object({ runId: RunId, claimId: OwnerCommandId }).optional(),
});

const RoomWorkspaceStateSnapshot: z.ZodType<RoomWorkspaceState> =
	AgentWorkspace.extend({
		memberId: MemberId,
		remoteRevision: z.number().int().nonnegative(),
		lastSyncedAt: z.string().nullable(),
		lastSyncError: z.string().nullable().default(null),
	});

const DeliveryEditionRecordSnapshot: z.ZodType<DeliveryEditionRecord> =
	EditionSnapshot.extend({
		finalizedBy: MemberId,
		finalizedAt: z.string(),
		seq: z.number().int().positive(),
	});

const DeliveryReviewStateSnapshot: z.ZodType<DeliveryReviewState> =
	z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("working") }),
		z.object({
			kind: z.literal("review"),
			sinceSeq: z.number().int().positive(),
			requestedBy: MemberId.optional(),
			summary: z.string().max(400).optional(),
		}),
		z.object({ kind: z.literal("final"), editionId: EditionId }),
	]);

const RoomSnapshotPayload = z.object({
	version: z.literal(1),
	lastSeq: z.number().int().nonnegative(),
	members: z.array(Member),
	items: z.array(TimelineItemSnapshot),
	runs: z.array(z.tuple([RunId, RunSnapshot])),
	context: SharedContextSnapshot.default(emptyContext),
	artifacts: z
		.array(z.tuple([ArtifactId, RoomArtifactRecordSnapshot]))
		.default([]),
	acceptedArtifacts: z
		.array(z.tuple([ArtifactName, AcceptedArtifactSnapshot]))
		.default([]),
	// Absent in snapshots written before checks existed.
	checks: z.array(z.tuple([CheckId, RoomCheckSnapshot])).default([]),
	// Absent in snapshots written before agents could ask for a command.
	commands: z.array(z.tuple([OwnerCommandId, RoomCommandSnapshot])).default([]),
	workspaces: z
		.array(z.tuple([WorkspaceId, RoomWorkspaceStateSnapshot]))
		.default([]),
	editions: z
		.array(z.tuple([EditionId, DeliveryEditionRecordSnapshot]))
		.default([]),
	deliveryReview: DeliveryReviewStateSnapshot.default({ kind: "working" }),
	hasEditionLifecycle: z.boolean().default(false),
});

export const serializeContext = (context: SharedContext): string =>
	JSON.stringify(context);

export const deserializeContext = (raw: string): SharedContext =>
	SharedContextSnapshot.parse(JSON.parse(raw));

export const serializeRoomState = (state: RoomState): string =>
	JSON.stringify({
		version: 1,
		lastSeq: state.lastSeq,
		members: state.members,
		items: state.items,
		runs: [...state.runs.entries()],
		context: state.context,
		artifacts: [...state.artifacts.entries()],
		acceptedArtifacts: [...state.acceptedArtifacts.entries()],
		checks: [...state.checks.entries()],
		commands: [...state.commands.entries()],
		workspaces: [...state.workspaces.entries()],
		editions: [...state.editions.entries()],
		deliveryReview: state.deliveryReview,
		hasEditionLifecycle: state.hasEditionLifecycle,
	});

export const deserializeRoomState = (raw: string): RoomState => {
	const parsed = RoomSnapshotPayload.parse(JSON.parse(raw));
	return {
		lastSeq: parsed.lastSeq,
		members: parsed.members,
		items: parsed.items,
		runs: new Map(parsed.runs),
		context: parsed.context,
		artifacts: new Map(parsed.artifacts),
		acceptedArtifacts: new Map(parsed.acceptedArtifacts),
		checks: new Map(parsed.checks),
		commands: new Map(parsed.commands),
		workspaces: new Map(parsed.workspaces),
		editions: new Map(parsed.editions),
		deliveryReview: parsed.deliveryReview,
		hasEditionLifecycle: parsed.hasEditionLifecycle,
	};
};

export { ContextPatch };
