import { z } from "zod";
import { ContextPatch } from "../../packages/contract/src/context.ts";
import {
	EditionSnapshot,
	Handle,
	Member,
	Message,
	RunOutcome,
	RunStep,
} from "../../packages/contract/src/events.ts";
import {
	ArtifactId,
	ClientMessageId,
	DeliveryId,
	EditionId,
	ImageId,
	MemberId,
	MessageId,
	RunId,
	UserId,
	WorkspaceId,
} from "../../packages/contract/src/ids.ts";
import { Thinking } from "../../packages/contract/src/thinking.ts";
import {
	AcceptanceStrategy,
	ArtifactName,
	MessageSyncOverride,
	RoomArtifact,
	Sha256,
	SyncMode,
	WorkspaceBacking,
} from "../../packages/contract/src/workspaces.ts";
import { hlcTimestampSchema } from "./hlc.ts";

export const meshDeliveryCreatedPayloadSchema = z.object({
	kind: z.literal("delivery.created"),
	delivery: z.object({
		id: DeliveryId,
		title: z.string().min(1).max(120),
		brief: z.string().max(4000),
		ownerId: MemberId,
		ownerUserId: UserId,
		ownerHandle: Handle,
		ownerDisplayName: z.string().min(1).max(60),
		createdAt: z.iso.datetime(),
	}),
});

export const meshOpPayloadSchema = z.discriminatedUnion("kind", [
	meshDeliveryCreatedPayloadSchema,
	z.object({
		kind: z.literal("member.joined"),
		member: Member,
	}),
	z.object({
		kind: z.literal("message.posted"),
		message: Message,
		clientMessageId: ClientMessageId.optional(),
		imageBlobs: z
			.array(
				z.object({
					imageId: ImageId,
					sha256: Sha256,
				}),
			)
			.max(10)
			.optional(),
	}),
	z.object({
		kind: z.literal("run.queued"),
		run: z.object({
			id: RunId,
			agentId: MemberId,
			triggerMessageId: MessageId,
			thinking: Thinking.optional(),
			sync: MessageSyncOverride.optional(),
		}),
	}),
	z.object({
		kind: z.literal("run.started"),
		runId: RunId,
	}),
	z.object({
		kind: z.literal("run.progress"),
		runId: RunId,
		step: RunStep,
		batch: z.number().int().nonnegative().optional(),
	}),
	z.object({
		kind: z.literal("run.finished"),
		runId: RunId,
		outcome: RunOutcome,
	}),
	z.object({
		kind: z.literal("run.cancel_requested"),
		runId: RunId,
		requestedBy: MemberId,
	}),
	z.object({
		kind: z.literal("context.patched"),
		authorId: MemberId,
		patches: z.array(ContextPatch).min(1).max(20),
	}),
	z.object({
		kind: z.literal("artifact.published"),
		artifact: RoomArtifact,
		blobSha256: Sha256.optional(),
	}),
	z.object({
		kind: z.literal("artifact.accepted"),
		artifactId: ArtifactId,
		lineageKey: ArtifactName,
		acceptedBy: MemberId,
		strategy: AcceptanceStrategy,
		note: z.string().trim().max(400).optional(),
	}),
	z.object({
		kind: z.literal("workspace.updated"),
		workspaceId: WorkspaceId,
		memberId: MemberId,
		backing: WorkspaceBacking.optional(),
		syncMode: SyncMode,
		remoteRevision: z.number().int().nonnegative().optional(),
		lastSyncedAt: z.iso.datetime().nullable().optional(),
	}),
	z.object({
		kind: z.literal("delivery.review_requested"),
		requestedBy: MemberId,
		summary: z.string().trim().max(400).optional(),
	}),
	z.object({
		kind: z.literal("edition.finalized"),
		edition: EditionSnapshot,
		finalizedBy: MemberId,
		strategy: AcceptanceStrategy,
	}),
	z.object({
		kind: z.literal("delivery.reopened"),
		reopenedBy: MemberId,
		fromEditionId: EditionId,
		reason: z.string().trim().max(400).optional(),
	}),
]);

export type MeshOpPayload = z.infer<typeof meshOpPayloadSchema>;

export const meshOpSchema = z.object({
	opId: z.string().min(1).max(128),
	deliveryId: DeliveryId,
	originNodeId: z.string().min(1).max(128),
	originSeq: z.number().int().positive(),
	hlc: hlcTimestampSchema,
	at: z.iso.datetime(),
	payload: meshOpPayloadSchema,
});

export type MeshOp = z.infer<typeof meshOpSchema>;

export const vectorClockSchema = z.record(
	z.string().min(1).max(128),
	z.number().int().nonnegative(),
);

export type VectorClock = z.infer<typeof vectorClockSchema>;
