import { z } from "zod";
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
	EditionId,
	MachineId,
	MemberId,
	MessageId,
	RunId,
	WorkspaceId,
} from "../../packages/contract/src/ids.ts";
import type {
	AcceptedArtifact,
	DeliveryEditionRecord,
	DeliveryReviewState,
	RoomArtifactRecord,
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
	nextBatch: z.number().int().nonnegative(),
	hop: z.number().int().min(1).optional(),
	status: RunStatusSnapshot,
	thinking: Thinking.optional(),
	sync: MessageSyncOverride.optional(),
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

const RoomWorkspaceStateSnapshot: z.ZodType<RoomWorkspaceState> =
	AgentWorkspace.extend({
		memberId: MemberId,
		remoteRevision: z.number().int().nonnegative(),
		lastSyncedAt: z.string().nullable(),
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
		workspaces: new Map(parsed.workspaces),
		editions: new Map(parsed.editions),
		deliveryReview: parsed.deliveryReview,
		hasEditionLifecycle: parsed.hasEditionLifecycle,
	};
};

export { ContextPatch };
