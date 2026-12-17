import { createHash } from "node:crypto";
import {
	type EditionSnapshot,
	type EventBody,
	Handle,
	type Member,
	type TimelineEvent,
} from "../../packages/contract/src/events.ts";
import type {
	ArtifactId,
	ClientMessageId,
	EditionId,
	ImageId,
	MemberId,
	MessageId,
	RunId,
	UserId,
} from "../../packages/contract/src/ids.ts";
import {
	effectiveReviewStatus,
	emptyRoom,
	latestEdition,
	type RoomState,
	type Run,
	reduceRoom,
} from "../../packages/contract/src/room.ts";
import type { Delivery } from "../../packages/contract/src/web-api.ts";
import type {
	ArtifactName,
	RoomArtifact,
	Sha256,
} from "../../packages/contract/src/workspaces.ts";
import { compareHlc } from "./hlc.ts";
import { meshOrgId } from "./identity.ts";
import type { MeshOp } from "./ops.ts";

export interface ProjectedDelivery {
	readonly delivery: Delivery;
	readonly events: readonly TimelineEvent[];
	readonly state: RoomState;
	readonly cancelRequestedRuns: ReadonlySet<RunId>;
	readonly pendingRuns: readonly Run[];
	readonly artifactBlobs: ReadonlyMap<ArtifactId, Sha256>;
	readonly imageBlobs: ReadonlyMap<ImageId, Sha256>;
	readonly clientMessageIndex: ReadonlyMap<string, MessageId>;
	readonly opOrderHash: string;
}

export function compareMeshOps(left: MeshOp, right: MeshOp): number {
	const leftIsCreated = left.payload.kind === "delivery.created" ? 0 : 1;
	const rightIsCreated = right.payload.kind === "delivery.created" ? 0 : 1;
	if (leftIsCreated !== rightIsCreated) {
		return leftIsCreated - rightIsCreated;
	}
	const hlcOrder = compareHlc(left.hlc, right.hlc);
	if (hlcOrder !== 0) {
		return hlcOrder;
	}
	if (left.originSeq !== right.originSeq) {
		return left.originSeq - right.originSeq;
	}
	if (left.opId === right.opId) {
		return 0;
	}
	return left.opId < right.opId ? -1 : 1;
}

function disambiguateHandle(
	desired: Handle,
	memberId: MemberId,
	usedHandles: ReadonlySet<string>,
): Handle {
	if (!usedHandles.has(desired)) {
		return desired;
	}
	const shortSuffix = memberId.slice(4, 8);
	const base = desired.slice(0, Math.max(1, 32 - shortSuffix.length - 1));
	const candidate = Handle.safeParse(`${base}-${shortSuffix}`);
	if (candidate.success && !usedHandles.has(candidate.data)) {
		return candidate.data;
	}
	for (let counter = 2; counter <= 999; counter += 1) {
		const suffix = `-${counter}`;
		const numbered = Handle.safeParse(
			`${desired.slice(0, Math.max(1, 32 - suffix.length))}${suffix}`,
		);
		if (numbered.success && !usedHandles.has(numbered.data)) {
			return numbered.data;
		}
	}
	return desired;
}

function clientMessageKey(
	authorId: MemberId,
	clientMessageId: ClientMessageId,
): string {
	return `${authorId}:${clientMessageId}`;
}

export function projectDelivery(
	ops: readonly MeshOp[],
): ProjectedDelivery | undefined {
	if (ops.length === 0) {
		return undefined;
	}

	// Deduplicate by opId first, then sort into canonical deterministic HLC order.
	const uniqueById = new Map<string, MeshOp>();
	for (const op of ops) {
		uniqueById.set(op.opId, op);
	}
	const sorted = [...uniqueById.values()].sort(compareMeshOps);

	const createdOp = sorted.find((op) => op.payload.kind === "delivery.created");
	if (
		createdOp === undefined ||
		createdOp.payload.kind !== "delivery.created"
	) {
		return undefined;
	}
	const meta = createdOp.payload.delivery;

	const events: TimelineEvent[] = [];
	const cancelRequestedRuns = new Set<RunId>();
	const artifactBlobs = new Map<ArtifactId, Sha256>();
	const imageBlobs = new Map<ImageId, Sha256>();
	const clientMessageIndex = new Map<string, MessageId>();

	const seenMemberIds = new Set<MemberId>();
	const seenHumanUserIds = new Set<UserId>();
	const usedHandles = new Set<string>();
	const seenMessageIds = new Set<MessageId>();
	const seenRunIds = new Set<RunId>();
	const finishedRunIds = new Set<RunId>();
	const seenArtifactIds = new Set<ArtifactId>();
	const seenEditionIds = new Set<EditionId>();

	// Lineage conflict resolution: assign strictly monotonic version numbers
	// and parent links in canonical HLC order so concurrent offline publishes
	// on different machines converge deterministically on every node.
	const lineageLatest = new Map<
		ArtifactName,
		{ readonly id: ArtifactId; readonly version: number }
	>();
	let lastEditionNumber = 0;
	let lastEditionId: EditionId | null = null;

	let state: RoomState = emptyRoom;
	let seq = 0;
	const orderHash = createHash("sha256");

	function emit(at: string, body: EventBody): void {
		seq += 1;
		const event: TimelineEvent = {
			deliveryId: meta.id,
			seq,
			at,
			...body,
		};
		events.push(event);
		state = reduceRoom(state, event);
	}

	for (const op of sorted) {
		orderHash.update(op.opId);
		orderHash.update("\0");
		const { payload } = op;
		switch (payload.kind) {
			case "delivery.created": {
				const ownerMember: Member = {
					id: meta.ownerId,
					kind: "human",
					userId: meta.ownerUserId,
					handle: meta.ownerHandle,
					displayName: meta.ownerDisplayName,
					role: "owner",
				};
				if (!seenMemberIds.has(ownerMember.id)) {
					seenMemberIds.add(ownerMember.id);
					seenHumanUserIds.add(ownerMember.userId);
					usedHandles.add(ownerMember.handle);
					emit(meta.createdAt, { kind: "member.joined", member: ownerMember });
				}
				break;
			}
			case "member.joined": {
				const rawMember = payload.member;
				if (seenMemberIds.has(rawMember.id)) {
					break;
				}
				if (
					rawMember.kind === "human" &&
					seenHumanUserIds.has(rawMember.userId)
				) {
					break;
				}
				const handle = disambiguateHandle(
					rawMember.handle,
					rawMember.id,
					usedHandles,
				);
				const member: Member = { ...rawMember, handle };
				seenMemberIds.add(member.id);
				if (member.kind === "human") {
					seenHumanUserIds.add(member.userId);
				}
				usedHandles.add(member.handle);
				emit(op.at, { kind: "member.joined", member });
				break;
			}
			case "message.posted": {
				if (seenMessageIds.has(payload.message.id)) {
					break;
				}
				if (payload.clientMessageId !== undefined) {
					const key = clientMessageKey(
						payload.message.authorId,
						payload.clientMessageId,
					);
					if (clientMessageIndex.has(key)) {
						break;
					}
					clientMessageIndex.set(key, payload.message.id);
				}
				seenMessageIds.add(payload.message.id);
				if (payload.imageBlobs !== undefined) {
					for (const item of payload.imageBlobs) {
						imageBlobs.set(item.imageId, item.sha256);
					}
				}
				emit(op.at, { kind: "message.posted", message: payload.message });
				break;
			}
			case "run.queued": {
				if (seenRunIds.has(payload.run.id)) {
					break;
				}
				seenRunIds.add(payload.run.id);
				emit(op.at, { kind: "run.queued", run: payload.run });
				break;
			}
			case "run.started": {
				if (
					!seenRunIds.has(payload.runId) ||
					finishedRunIds.has(payload.runId)
				) {
					break;
				}
				emit(op.at, { kind: "run.started", runId: payload.runId });
				break;
			}
			case "run.progress": {
				if (
					!seenRunIds.has(payload.runId) ||
					finishedRunIds.has(payload.runId)
				) {
					break;
				}
				emit(op.at, {
					kind: "run.progress",
					runId: payload.runId,
					step: payload.step,
					...(payload.batch !== undefined ? { batch: payload.batch } : {}),
				});
				break;
			}
			case "run.finished": {
				if (
					!seenRunIds.has(payload.runId) ||
					finishedRunIds.has(payload.runId)
				) {
					break;
				}
				finishedRunIds.add(payload.runId);
				emit(op.at, {
					kind: "run.finished",
					runId: payload.runId,
					outcome: payload.outcome,
				});
				break;
			}
			case "run.cancel_requested": {
				cancelRequestedRuns.add(payload.runId);
				break;
			}
			case "context.patched": {
				emit(op.at, {
					kind: "context.patched",
					authorId: payload.authorId,
					patches: payload.patches,
				});
				break;
			}
			case "artifact.published": {
				if (seenArtifactIds.has(payload.artifact.id)) {
					break;
				}
				seenArtifactIds.add(payload.artifact.id);
				const previous = lineageLatest.get(payload.artifact.lineageKey);
				const resolvedArtifact: RoomArtifact = {
					...payload.artifact,
					version: previous === undefined ? 1 : previous.version + 1,
					parentArtifactId: previous === undefined ? null : previous.id,
				};
				lineageLatest.set(resolvedArtifact.lineageKey, {
					id: resolvedArtifact.id,
					version: resolvedArtifact.version,
				});
				if (payload.blobSha256 !== undefined) {
					artifactBlobs.set(resolvedArtifact.id, payload.blobSha256);
				} else if (resolvedArtifact.source.kind === "file") {
					artifactBlobs.set(
						resolvedArtifact.id,
						resolvedArtifact.source.sha256,
					);
				}
				emit(op.at, {
					kind: "artifact.published",
					artifact: resolvedArtifact,
				});
				break;
			}
			case "artifact.accepted": {
				if (!state.artifacts.has(payload.artifactId)) {
					break;
				}
				emit(op.at, {
					kind: "artifact.accepted",
					artifactId: payload.artifactId,
					lineageKey: payload.lineageKey,
					acceptedBy: payload.acceptedBy,
					strategy: payload.strategy,
					...(payload.note !== undefined ? { note: payload.note } : {}),
				});
				break;
			}
			case "workspace.updated": {
				emit(op.at, {
					kind: "workspace.updated",
					workspaceId: payload.workspaceId,
					memberId: payload.memberId,
					...(payload.backing !== undefined
						? { backing: payload.backing }
						: {}),
					syncMode: payload.syncMode,
					...(payload.remoteRevision !== undefined
						? { remoteRevision: payload.remoteRevision }
						: {}),
					...(payload.lastSyncedAt !== undefined
						? { lastSyncedAt: payload.lastSyncedAt }
						: {}),
				});
				break;
			}
			case "delivery.review_requested": {
				emit(op.at, {
					kind: "delivery.review_requested",
					requestedBy: payload.requestedBy,
					...(payload.summary !== undefined
						? { summary: payload.summary }
						: {}),
				});
				break;
			}
			case "edition.finalized": {
				if (seenEditionIds.has(payload.edition.id)) {
					break;
				}
				seenEditionIds.add(payload.edition.id);
				lastEditionNumber += 1;
				const prevEditionId: EditionId | null = lastEditionId;
				const resolvedEdition: EditionSnapshot = {
					...payload.edition,
					number: lastEditionNumber,
					basedOnEditionId: prevEditionId,
				};
				lastEditionId = resolvedEdition.id;
				emit(op.at, {
					kind: "edition.finalized",
					edition: resolvedEdition,
					finalizedBy: payload.finalizedBy,
					strategy: payload.strategy,
				});
				break;
			}
			case "delivery.reopened": {
				if (!state.editions.has(payload.fromEditionId)) {
					break;
				}
				emit(op.at, {
					kind: "delivery.reopened",
					reopenedBy: payload.reopenedBy,
					fromEditionId: payload.fromEditionId,
					...(payload.reason !== undefined ? { reason: payload.reason } : {}),
				});
				break;
			}
			default: {
				const unreachable: never = payload;
				void unreachable;
				break;
			}
		}
	}

	const pendingRuns: Run[] = [];
	for (const run of state.runs.values()) {
		if (run.status.kind !== "finished") {
			pendingRuns.push(run);
		}
	}

	const latest = latestEdition(state);
	const delivery: Delivery = {
		id: meta.id,
		title: meta.title,
		brief: meta.brief,
		ownerId: meta.ownerId,
		createdAt: meta.createdAt,
		orgId: meshOrgId,
		reviewStatus: effectiveReviewStatus(state),
		latestEditionNumber: latest?.number ?? 0,
	};

	return {
		delivery,
		events,
		state,
		cancelRequestedRuns,
		pendingRuns,
		artifactBlobs,
		imageBlobs,
		clientMessageIndex,
		opOrderHash: orderHash.digest("hex"),
	};
}
