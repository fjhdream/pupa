import { randomBytes } from "node:crypto";
import { z } from "zod";
import type {
	Member,
	TimelineEvent,
} from "../../../../packages/contract/src/events.ts";
import {
	AgentConfig,
	EventEnvelope,
	Handle,
	Role,
} from "../../../../packages/contract/src/events.ts";
import type { ClientMessageId } from "../../../../packages/contract/src/ids.ts";
import {
	DeliveryId,
	MachineId,
	MemberId,
	OwnerCommandId,
	RunId,
	UserId,
} from "../../../../packages/contract/src/ids.ts";
import type {
	Capability,
	Standing,
} from "../../../../packages/contract/src/orgs.ts";
import { Email } from "../../../../packages/contract/src/web-api.ts";
import { deserializeRoomState } from "../../room-snapshot.ts";
import { parseJson } from "../../sql-values.ts";
import type { Invite } from "../../store.ts";
import { DeliveryRecord } from "../../store.ts";
import { readStoredEvent } from "../../stored-event.ts";
export type StoredRule = {
	readonly by: readonly Exclude<Standing, "self-serve">[];
	readonly rolesNeed?: Capability;
};

export type RoomLease = {
	holderId: string;
	epoch: number;
	expiresAt: string;
};

// A yes no run has used yet. It goes when a run uses it or is queued for it.
export interface OwedCommandRun {
	commandId: OwnerCommandId;
	deliveryId: DeliveryId;
	machineId: MachineId;
	createdAt: string;
}

export const OwedCommandRunRow = z
	.object({
		command_id: OwnerCommandId,
		delivery_id: DeliveryId,
		machine_id: MachineId,
		created_at: z.string(),
	})
	.transform(
		(row): OwedCommandRun => ({
			commandId: row.command_id,
			deliveryId: row.delivery_id,
			machineId: row.machine_id,
			createdAt: row.created_at,
		}),
	);

export const newOutboxId = () => `obx_${randomBytes(12).toString("hex")}`;

export const DeliveryRow = z
	.object({
		id: z.string(),
		title: z.string(),
		brief: z.string(),
		owner_id: z.string(),
		created_at: z.string(),
		org_id: z.string(),
		review_status: z.string().optional(),
		latest_edition_number: z.number().int().nonnegative().optional(),
	})
	.transform((row) =>
		DeliveryRecord.parse({
			id: row.id,
			title: row.title,
			brief: row.brief,
			ownerId: row.owner_id,
			createdAt: row.created_at,
			orgId: row.org_id,
			...(row.review_status === undefined
				? {}
				: { reviewStatus: row.review_status }),
			...(row.latest_edition_number === undefined ||
			row.latest_edition_number === 0
				? {}
				: { latestEditionNumber: row.latest_edition_number }),
		}),
	);

export const InviteRow = z
	.object({
		token_hash: z.string(),
		delivery_id: DeliveryId,
		delivery_title: z.string(),
		email: Email,
		inviter_name: z.string(),
		created_at: z.string(),
		expires_at: z.string(),
		accepted_at: z.string().nullable(),
	})
	.transform(
		(row): Invite => ({
			tokenHash: row.token_hash,
			deliveryId: row.delivery_id,
			deliveryTitle: row.delivery_title,
			email: row.email,
			inviterName: row.inviter_name,
			createdAt: row.created_at,
			expiresAt: row.expires_at,
			acceptedAt: row.accepted_at,
		}),
	);

export const RoomMemberRow = z
	.object({
		member_id: MemberId,
		kind: z.enum(["human", "agent"]),
		user_id: z.string().nullable(),
		handle: Handle,
		display_name: z.string(),
		role: z.string().nullable(),
		agent_json: z.string().nullable(),
	})
	.transform((row): Member => {
		if (row.kind === "human") {
			return {
				id: row.member_id,
				kind: "human",
				userId: UserId.parse(row.user_id),
				handle: row.handle,
				displayName: row.display_name,
				role: Role.parse(row.role),
			};
		}
		return {
			id: row.member_id,
			kind: "agent",
			handle: row.handle,
			displayName: row.display_name,
			agent: AgentConfig.parse(parseJson(row.agent_json ?? "null")),
		};
	});

export const LeaseRow = z
	.object({
		holder_id: z.string(),
		epoch: z.number(),
		expires_at: z.string(),
	})
	.transform(
		(row): RoomLease => ({
			holderId: row.holder_id,
			epoch: row.epoch,
			expiresAt: row.expires_at,
		}),
	);

export const SnapshotRow = z
	.object({
		seq: z.number(),
		state_json: z.string(),
	})
	.transform((row) => ({
		seq: row.seq,
		state: deserializeRoomState(row.state_json),
	}));

export const EventRow = z
	.object({
		delivery_id: z.string(),
		seq: z.number(),
		at: z.string(),
		payload: z.string(),
	})
	.transform(
		(row): TimelineEvent => ({
			...EventEnvelope.parse({
				deliveryId: row.delivery_id,
				seq: row.seq,
				at: row.at,
			}),
			...readStoredEvent(parseJson(row.payload)),
		}),
	);

export type ClientMessageKey = {
	deliveryId: DeliveryId;
	authorId: MemberId;
	clientMessageId: ClientMessageId;
};

export type InviteInsert = {
	tokenHash: string;
	deliveryId: DeliveryId;
	email: Email;
	createdBy: UserId;
	createdAt: string;
	expiresAt: string;
};

export const deliveryColumns =
	"d.id, d.title, d.brief, d.owner_id, d.created_at, d.org_id";

export const OutboxRunMetadata = z.object({
	run: z.object({
		id: RunId,
		agentId: MemberId,
	}),
	queuedSeq: z.number().int().nonnegative().optional(),
});
