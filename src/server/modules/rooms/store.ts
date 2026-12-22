import { z } from "zod";
import type { TimelineEvent } from "../../../../packages/contract/src/events.ts";
import {
	DeliveryId,
	MessageId,
} from "../../../../packages/contract/src/ids.ts";
import { imagesOf } from "../../../../packages/contract/src/images.ts";
import {
	effectiveReviewStatus,
	emptyRoom,
	latestEdition,
	reduceRoom,
} from "../../../../packages/contract/src/room.ts";
import { serializeRoomState } from "../../room-snapshot.ts";
import type { OutboxInsert, Store, StoreSql } from "../../store.ts";
import { StaleRoomLeaseError } from "../../store.ts";
import { UserRow, userColumns } from "../accounts/rows.ts";
import type { ClientMessageKey } from "./rows.ts";
import {
	DeliveryRow,
	deliveryColumns,
	EventRow,
	InviteRow,
	LeaseRow,
	newOutboxId,
	OutboxRunMetadata,
	OwedCommandRunRow,
	RoomMemberRow,
	SnapshotRow,
} from "./rows.ts";

export type EventsAfter = (
	deliveryId: DeliveryId,
	seq: number,
	limit?: number,
) => Promise<TimelineEvent[]>;

export type RoomsStore = Pick<
	Store,
	| "acceptInvite"
	| "acquireRoomLease"
	| "appendRoomEvents"
	| "claimClientMessageId"
	| "closeInvitesNotAllowedBy"
	| "deliveriesForUser"
	| "deliveriesWithUnfinishedRuns"
	| "delivery"
	| "eventsAfter"
	| "latestEventSeq"
	| "insertDelivery"
	| "insertInvite"
	| "invite"
	| "inviterOf"
	| "messageByClientId"
	| "oweCommandRun"
	| "parkRoomLease"
	| "pendingOutboxRunIds"
	| "releaseRoomLease"
	| "renewRoomLease"
	| "roomMembers"
	| "roomSeat"
	| "roomSnapshot"
	| "saveRoomSnapshot"
	| "transaction"
	| "accountByEmail"
	| "bindImageClaimToMessage"
	| "claimPendingImageCompletion"
	| "deletePendingImageClaim"
	| "deleteUnboundImageClaim"
	| "hasImageRef"
	| "imageClaim"
	| "insertImageClaim"
	| "insertUserIfAbsent"
	| "insertWorkspace"
	| "machine"
	| "machineLastSeen"
	| "machineState"
	| "markImageClaimStaged"
	| "orgStanding"
	| "orgsOf"
	| "releasePendingImageCompletion"
	| "unfinishedDurableRuns"
	| "updateImageClaimContent"
	| "updateImageClaimObjectKey"
>;

export interface RoomsArtifactProjection {
	readonly insertNonFileArtifact: (
		event: Extract<TimelineEvent, { kind: "artifact.published" }>,
	) => Promise<void>;
	readonly legacyReviewStatusFor: (
		deliveryId: DeliveryId,
	) => Promise<"working" | "review" | "final">;
}

export function deliveryReviewMarker({ query }: Pick<StoreSql, "query">) {
	return async (deliveryId: DeliveryId): Promise<void> => {
		await query(
			"UPDATE deliveries SET review_status = 'review' WHERE id = $1",
			[deliveryId],
		);
	};
}

export const roomsStoreOver = (
	{ query, one, many, changed, transaction, inTransaction }: StoreSql,
	artifacts: RoomsArtifactProjection,
): Pick<
	Store,
	| "backfillReadModels"
	| "insertDelivery"
	| "delivery"
	| "deliveries"
	| "deliveriesForUser"
	| "deliveriesInOrgFor"
	| "deliveriesInOrg"
	| "deliveriesWithUnfinishedRuns"
	| "roomSeat"
	| "roomMembers"
	| "acquireRoomLease"
	| "renewRoomLease"
	| "parkRoomLease"
	| "releaseRoomLease"
	| "roomLease"
	| "roomSnapshot"
	| "saveRoomSnapshot"
	| "appendRoomEvents"
	| "insertEvents"
	| "eventsAfter"
	| "latestEventSeq"
	| "messageByClientId"
	| "claimClientMessageId"
	| "insertInvite"
	| "invite"
	| "inviterOf"
	| "acceptInvite"
	| "closeInvitesNotAllowedBy"
	| "oweCommandRun"
	| "owedCommandRuns"
	| "settleOwedCommandRun"
> => {
	const deliveryListColumns = `${deliveryColumns}, d.review_status, d.latest_edition_number`;
	const messageHolding = ({
		deliveryId,
		authorId,
		clientMessageId,
	}: ClientMessageKey) =>
		one(
			"SELECT message_id FROM client_message_ids WHERE delivery_id = $1 AND author_id = $2 AND client_message_id = $3",
			[deliveryId, authorId, clientMessageId],
			(row) => z.object({ message_id: MessageId }).parse(row).message_id,
		);

	const projectEvents = async (events: readonly TimelineEvent[]) => {
		for (const event of events) {
			if (event.kind === "member.joined") {
				const { member } = event;
				await query(
					`INSERT INTO room_members (
						delivery_id, member_id, kind, user_id, handle, display_name, role, agent_json, joined_seq
					) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
					ON CONFLICT (delivery_id, member_id) DO NOTHING`,
					[
						event.deliveryId,
						member.id,
						member.kind,
						member.kind === "human" ? member.userId : null,
						member.handle,
						member.displayName,
						member.kind === "human" ? member.role : null,
						member.kind === "agent" ? JSON.stringify(member.agent) : null,
						event.seq,
					],
				);
			} else if (event.kind === "message.posted") {
				for (const image of imagesOf(event.message)) {
					await query(
						`INSERT INTO room_image_refs (delivery_id, image_id, message_id, bound_seq)
						VALUES ($1, $2, $3, $4)
						ON CONFLICT (delivery_id, image_id) DO NOTHING`,
						[event.deliveryId, image.id, event.message.id, event.seq],
					);
					await query(
						`UPDATE image_claims
						SET status = 'committed', expires_at = NULL, message_id = COALESCE(message_id, $1)
						WHERE id = $2 AND delivery_id = $3`,
						[event.message.id, image.id, event.deliveryId],
					);
				}
			} else if (event.kind === "artifact.published") {
				if (event.artifact.source.kind !== "file") {
					await artifacts.insertNonFileArtifact(event);
				}
				await query(
					"UPDATE deliveries SET review_status = 'review' WHERE id = $1",
					[event.deliveryId],
				);
			} else if (event.kind === "delivery.review_requested") {
				await query(
					`UPDATE deliveries
					SET has_edition_lifecycle = true,
						review_status = CASE WHEN review_status = 'final' THEN 'final' ELSE 'review' END
					WHERE id = $1`,
					[event.deliveryId],
				);
			} else if (event.kind === "edition.finalized") {
				await query(
					`INSERT INTO delivery_editions (
						id, delivery_id, edition_number, summary, artifact_ids_json,
						finalized_by, based_on_edition_id, seq, finalized_at
					) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
					ON CONFLICT (id) DO NOTHING`,
					[
						event.edition.id,
						event.deliveryId,
						event.edition.number,
						event.edition.summary,
						JSON.stringify(event.edition.artifactIds),
						event.finalizedBy,
						event.edition.basedOnEditionId,
						event.seq,
						event.at,
					],
				);
				await query(
					`UPDATE deliveries
					SET has_edition_lifecycle = true,
						review_status = 'final',
						latest_edition_number = GREATEST(latest_edition_number, $2)
					WHERE id = $1`,
					[event.deliveryId, event.edition.number],
				);
			} else if (event.kind === "delivery.reopened") {
				await query(
					`UPDATE deliveries
					SET has_edition_lifecycle = true,
						review_status = 'review'
					WHERE id = $1`,
					[event.deliveryId],
				);
			} else if (event.kind === "artifact.accepted") {
				const lifecycle = await one(
					"SELECT has_edition_lifecycle FROM deliveries WHERE id = $1",
					[event.deliveryId],
					(row) => z.object({ has_edition_lifecycle: z.boolean() }).parse(row),
				);
				if (lifecycle !== undefined && !lifecycle.has_edition_lifecycle) {
					const reviewStatus = await artifacts.legacyReviewStatusFor(
						event.deliveryId,
					);
					await query(
						"UPDATE deliveries SET review_status = $2 WHERE id = $1",
						[event.deliveryId, reviewStatus],
					);
				}
			}
		}
	};

	const writeEventsAndProjections = async (
		events: readonly TimelineEvent[],
		outboxItems: readonly OutboxInsert[],
	) => {
		for (const { deliveryId, seq, at, ...body } of events) {
			await query(
				"INSERT INTO events (delivery_id, seq, at, payload) VALUES ($1, $2, $3, $4)",
				[deliveryId, seq, at, JSON.stringify(body)],
			);
		}
		await projectEvents(events);
		for (const item of outboxItems) {
			let runId = item.runId ?? null;
			let agentId = item.agentId ?? null;
			let eventSeq = item.eventSeq ?? null;
			if (
				item.topic === "run.queued" &&
				(runId === null || agentId === null || eventSeq === null)
			) {
				const parsed = OutboxRunMetadata.safeParse(item.payload);
				if (parsed.success) {
					runId ??= parsed.data.run.id;
					agentId ??= parsed.data.run.agentId;
					eventSeq ??= parsed.data.queuedSeq ?? null;
					if (eventSeq === null) {
						const matched = events.find(
							(ev) =>
								ev.kind === "run.queued" && ev.run.id === parsed.data.run.id,
						);
						if (matched !== undefined) eventSeq = matched.seq;
					}
				}
			}
			await query(
				`INSERT INTO outbox (
					id, topic, delivery_id, run_id, agent_id, event_seq, payload, created_at
				)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
				ON CONFLICT (id) DO NOTHING`,
				[
					item.id ?? newOutboxId(),
					item.topic,
					item.deliveryId,
					runId,
					agentId,
					eventSeq,
					JSON.stringify(item.payload),
					item.createdAt,
				],
			);
		}
	};

	return {
		backfillReadModels: async () => {
			const hasEditions =
				(
					await one(
						`SELECT EXISTS (
							SELECT 1 FROM information_schema.columns
							WHERE table_schema = current_schema()
							  AND table_name = 'deliveries'
							  AND column_name = 'has_edition_lifecycle'
						) AS ready`,
						[],
						(row) => z.object({ ready: z.boolean() }).parse(row),
					)
				)?.ready ?? false;
			const unprojected = await many(
				hasEditions
					? `SELECT d.id
					FROM deliveries d
					WHERE (
						EXISTS (SELECT 1 FROM events e WHERE e.delivery_id = d.id)
						AND NOT EXISTS (SELECT 1 FROM room_members m WHERE m.delivery_id = d.id)
					) OR (
						d.has_edition_lifecycle = false
						AND EXISTS (
							SELECT 1 FROM events e
							WHERE e.delivery_id = d.id
							  AND artifact_event_field(e.payload, 'kind') IN (
								'delivery.review_requested',
								'edition.finalized',
								'delivery.reopened'
							  )
						)
					) OR (
						EXISTS (
							SELECT 1 FROM events e
							WHERE e.delivery_id = d.id
							  AND artifact_event_field(e.payload, 'kind') = 'edition.finalized'
						)
						AND NOT EXISTS (
							SELECT 1 FROM delivery_editions de WHERE de.delivery_id = d.id
						)
					)`
					: `SELECT d.id
					FROM deliveries d
					WHERE EXISTS (SELECT 1 FROM events e WHERE e.delivery_id = d.id)
					  AND NOT EXISTS (SELECT 1 FROM room_members m WHERE m.delivery_id = d.id)`,
				[],
				(row) => z.object({ id: DeliveryId }).parse(row).id,
			);
			for (const deliveryId of unprojected) {
				await transaction(deliveryId, async () => {
					const events = await many(
						"SELECT delivery_id, seq, at, payload FROM events WHERE delivery_id = $1 ORDER BY seq",
						[deliveryId],
						(row) => EventRow.parse(row),
					);
					await projectEvents(events);
					if (hasEditions) {
						const state = events.reduce(reduceRoom, emptyRoom);
						if (state.hasEditionLifecycle) {
							await query(
								`UPDATE deliveries
								SET review_status = $2,
									latest_edition_number = $3,
									has_edition_lifecycle = true
								WHERE id = $1`,
								[
									deliveryId,
									effectiveReviewStatus(state),
									latestEdition(state)?.number ?? 0,
								],
							);
						}
					}
				});
			}
		},
		insertDelivery: async (delivery) => {
			await query(
				"INSERT INTO deliveries (id, title, brief, owner_id, created_at, org_id) VALUES ($1, $2, $3, $4, $5, $6)",
				[
					delivery.id,
					delivery.title,
					delivery.brief,
					delivery.ownerId,
					delivery.createdAt,
					delivery.orgId,
				],
			);
		},
		delivery: (id) =>
			one(
				`SELECT ${deliveryColumns} FROM deliveries d WHERE d.id = $1`,
				[id],
				(row) => DeliveryRow.parse(row),
			),
		deliveries: () =>
			many(
				`SELECT ${deliveryColumns} FROM deliveries d ORDER BY d.created_at DESC, d.row_id DESC`,
				[],
				(row) => DeliveryRow.parse(row),
			),
		deliveriesForUser: (userId) =>
			many(
				`SELECT ${deliveryListColumns}
				FROM deliveries d
				WHERE EXISTS (
					SELECT 1 FROM room_members m
					WHERE m.delivery_id = d.id AND m.kind = 'human' AND m.user_id = $1
				)
				ORDER BY d.created_at DESC, d.row_id DESC`,
				[userId],
				(row) => DeliveryRow.parse(row),
			),
		deliveriesInOrgFor: (orgId, userId) =>
			many(
				`SELECT ${deliveryListColumns}
				FROM deliveries d
				WHERE d.org_id = $1 AND EXISTS (
					SELECT 1 FROM room_members m
					WHERE m.delivery_id = d.id AND m.kind = 'human' AND m.user_id = $2
				)
				ORDER BY d.created_at DESC, d.row_id DESC`,
				[orgId, userId],
				(row) => DeliveryRow.parse(row),
			),
		deliveriesInOrg: (orgId) =>
			many(
				`SELECT ${deliveryListColumns}
				FROM deliveries d
				WHERE d.org_id = $1
				ORDER BY d.created_at DESC, d.row_id DESC`,
				[orgId],
				(row) => DeliveryRow.parse(row),
			),
		deliveriesWithUnfinishedRuns: () =>
			many(
				`SELECT DISTINCT delivery_id FROM durable_runs WHERE status != 'finished'
				UNION
				SELECT delivery_id FROM events
				WHERE payload LIKE '%"kind":"run.queued"%' OR payload LIKE '%"kind":"run.finished"%'
				GROUP BY delivery_id
				HAVING SUM(CASE WHEN payload LIKE '%"kind":"run.queued"%' THEN 1 ELSE 0 END)
				     > SUM(CASE WHEN payload LIKE '%"kind":"run.finished"%' THEN 1 ELSE 0 END)`,
				[],
				(row) => z.object({ delivery_id: DeliveryId }).parse(row).delivery_id,
			),
		roomSeat: async (deliveryId, userId) => {
			const delivery = await one(
				`SELECT ${deliveryColumns} FROM deliveries d WHERE d.id = $1`,
				[deliveryId],
				(row) => DeliveryRow.parse(row),
			);
			if (delivery === undefined) return "not_found";
			const member = await one(
				`SELECT member_id, kind, user_id, handle, display_name, role, agent_json
				FROM room_members
				WHERE delivery_id = $1 AND kind = 'human' AND user_id = $2
				ORDER BY joined_seq ASC
				LIMIT 1`,
				[deliveryId, userId],
				(row) => RoomMemberRow.parse(row),
			);
			if (member === undefined || member.kind !== "human") return "not_member";
			return { delivery, member };
		},
		roomMembers: (deliveryId) =>
			many(
				`SELECT member_id, kind, user_id, handle, display_name, role, agent_json
				FROM room_members
				WHERE delivery_id = $1
				ORDER BY joined_seq ASC`,
				[deliveryId],
				(row) => RoomMemberRow.parse(row),
			),
		acquireRoomLease: (deliveryId, holderId, nowIso, expiresAtIso) =>
			one(
				`INSERT INTO room_leases (delivery_id, holder_id, epoch, expires_at)
				VALUES ($1, $2, 1, $3)
				ON CONFLICT (delivery_id) DO UPDATE SET
					holder_id = excluded.holder_id,
					epoch = CASE
						WHEN (room_leases.holder_id = $2 AND room_leases.expires_at > $4)
						  OR room_leases.holder_id = $5
						THEN room_leases.epoch
						ELSE room_leases.epoch + 1
					END,
					expires_at = excluded.expires_at
				WHERE room_leases.holder_id = $2
				   OR room_leases.holder_id = $5
				   OR room_leases.expires_at <= $4
				RETURNING holder_id, epoch, expires_at`,
				[deliveryId, holderId, expiresAtIso, nowIso, `idle:${holderId}`],
				(row) => LeaseRow.parse(row),
			),
		renewRoomLease: (deliveryId, holderId, epoch, expiresAtIso) =>
			changed(
				`UPDATE room_leases
				SET expires_at = $4
				WHERE delivery_id = $1 AND holder_id = $2 AND epoch = $3`,
				[deliveryId, holderId, epoch, expiresAtIso],
			),
		parkRoomLease: async (deliveryId, holderId, epoch) => {
			await query(
				`UPDATE room_leases
				SET holder_id = $4, expires_at = '1970-01-01T00:00:00.000Z'
				WHERE delivery_id = $1 AND holder_id = $2 AND epoch = $3`,
				[deliveryId, holderId, epoch, `idle:${holderId}`],
			);
		},
		releaseRoomLease: async (deliveryId, holderId, epoch) => {
			await query(
				`UPDATE room_leases
				SET holder_id = '', expires_at = '1970-01-01T00:00:00.000Z'
				WHERE delivery_id = $1 AND (holder_id = $2 OR holder_id = $4) AND epoch = $3`,
				[deliveryId, holderId, epoch, `idle:${holderId}`],
			);
		},
		roomLease: (deliveryId) =>
			one(
				"SELECT holder_id, epoch, expires_at FROM room_leases WHERE delivery_id = $1",
				[deliveryId],
				(row) => LeaseRow.parse(row),
			),
		roomSnapshot: (deliveryId) =>
			one(
				"SELECT seq, state_json FROM room_snapshots WHERE delivery_id = $1",
				[deliveryId],
				(row) => SnapshotRow.parse(row),
			),
		saveRoomSnapshot: async (deliveryId, seq, state, updatedAt) => {
			await query(
				`INSERT INTO room_snapshots (delivery_id, seq, state_json, updated_at)
				VALUES ($1, $2, $3, $4)
				ON CONFLICT (delivery_id) DO UPDATE SET
					seq = excluded.seq,
					state_json = excluded.state_json,
					updated_at = excluded.updated_at
				WHERE excluded.seq > room_snapshots.seq`,
				[deliveryId, seq, serializeRoomState(state), updatedAt],
			);
		},
		appendRoomEvents: ({
			deliveryId,
			holderId,
			epoch,
			events,
			outboxItems = [],
			snapshot,
		}) => {
			const write = async () => {
				const locked =
					(
						await query(
							`SELECT 1 FROM room_leases
							WHERE delivery_id = $1
							  AND epoch = $2
							  AND (holder_id = $3 OR holder_id = $4)
							FOR UPDATE`,
							[deliveryId, epoch, holderId, `idle:${holderId}`],
						)
					).rows.length > 0;
				if (!locked) {
					throw new StaleRoomLeaseError(deliveryId, epoch);
				}
				if (events.length > 0 || outboxItems.length > 0) {
					await writeEventsAndProjections(events, outboxItems);
				}
				if (snapshot !== undefined) {
					await query(
						`INSERT INTO room_snapshots (delivery_id, seq, state_json, updated_at)
						VALUES ($1, $2, $3, $4)
						ON CONFLICT (delivery_id) DO UPDATE SET
							seq = excluded.seq,
							state_json = excluded.state_json,
							updated_at = excluded.updated_at
						WHERE excluded.seq > room_snapshots.seq`,
						[
							deliveryId,
							snapshot.seq,
							serializeRoomState(snapshot.state),
							snapshot.updatedAt,
						],
					);
				}
			};
			return inTransaction() ? write() : transaction(deliveryId, write);
		},
		insertEvents: (events) => {
			const write = () => writeEventsAndProjections(events, []);
			const [first] = events;
			return inTransaction() || first === undefined
				? write()
				: transaction(first.deliveryId, write);
		},
		latestEventSeq: async (deliveryId) =>
			(await one(
				"SELECT seq FROM events WHERE delivery_id = $1 ORDER BY seq DESC LIMIT 1",
				[deliveryId],
				(row) => z.object({ seq: z.number() }).parse(row).seq,
			)) ?? 0,
		eventsAfter: (deliveryId, seq, limit) =>
			many(
				`SELECT delivery_id, seq, at, payload FROM events WHERE delivery_id = $1 AND seq > $2 ORDER BY seq${limit === undefined ? "" : " LIMIT $3"}`,
				limit === undefined ? [deliveryId, seq] : [deliveryId, seq, limit],
				(row) => EventRow.parse(row),
			),
		messageByClientId: (key) => messageHolding(key),
		claimClientMessageId: async (key, messageId) => {
			const claimed = await changed(
				"INSERT INTO client_message_ids (delivery_id, author_id, client_message_id, message_id) VALUES ($1, $2, $3, $4) ON CONFLICT (delivery_id, author_id, client_message_id) DO NOTHING",
				[key.deliveryId, key.authorId, key.clientMessageId, messageId],
			);
			if (claimed) return messageId;
			const holder = await messageHolding(key);
			if (holder === undefined) {
				throw new Error("A client message ID is taken but holds no message.");
			}
			return holder;
		},
		insertInvite: async (invite) => {
			await query(
				"INSERT INTO invites (token_hash, delivery_id, email, created_by, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6)",
				[
					invite.tokenHash,
					invite.deliveryId,
					invite.email,
					invite.createdBy,
					invite.createdAt,
					invite.expiresAt,
				],
			);
		},
		invite: (tokenHash) =>
			one(
				"SELECT invites.*, deliveries.title AS delivery_title, users.display_name AS inviter_name FROM invites JOIN deliveries ON deliveries.id = invites.delivery_id JOIN users ON users.id = invites.created_by WHERE invites.token_hash = $1",
				[tokenHash],
				(row) => InviteRow.parse(row),
			),
		inviterOf: (tokenHash) =>
			one(
				`SELECT ${userColumns} FROM invites JOIN users ON users.id = invites.created_by WHERE invites.token_hash = $1`,
				[tokenHash],
				(row) => UserRow.parse(row),
			),
		acceptInvite: (tokenHash, at) =>
			changed(
				"UPDATE invites SET accepted_at = $1 WHERE token_hash = $2 AND accepted_at IS NULL",
				[at, tokenHash],
			),
		closeInvitesNotAllowedBy: async (deliveryId, rule, at) => {
			const params: unknown[] = [at, deliveryId];
			const bound = (value: unknown) => {
				params.push(value);
				return `$${params.length}`;
			};
			const keeps = rule.by.map(
				(standing) =>
					`created_by IN (SELECT m.user_id FROM deliveries d JOIN org_members m ON m.org_id = d.org_id WHERE d.id = $2 AND m.role = ${bound(standing)})`,
			);
			await query(
				`UPDATE invites SET expires_at = $1
				WHERE delivery_id = $2 AND accepted_at IS NULL AND expires_at > $1
				  AND NOT (${["FALSE", ...keeps].join(" OR ")})`,
				params,
			);
		},
		oweCommandRun: async ({ commandId, deliveryId, machineId, createdAt }) => {
			await query(
				`INSERT INTO owed_command_runs (command_id, delivery_id, machine_id, created_at)
				VALUES ($1, $2, $3, $4)
				ON CONFLICT (command_id) DO NOTHING`,
				[commandId, deliveryId, machineId, createdAt],
			);
		},
		owedCommandRuns: (machineId) =>
			many(
				`SELECT o.command_id, o.delivery_id, o.machine_id, o.created_at
				FROM owed_command_runs o
				JOIN machines m ON m.id = o.machine_id
				WHERE m.revoked_at IS NULL AND m.connection_id IS NOT NULL
				  AND ($1::text IS NULL OR o.machine_id = $1)
				ORDER BY o.created_at, o.command_id`,
				[machineId ?? null],
				(row) => OwedCommandRunRow.parse(row),
			),
		settleOwedCommandRun: async (commandId) => {
			await query("DELETE FROM owed_command_runs WHERE command_id = $1", [
				commandId,
			]);
		},
	};
};
