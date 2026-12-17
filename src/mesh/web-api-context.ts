import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { ApiErrorCode } from "../../packages/contract/src/errors.ts";
import type {
	HumanMember,
	Member,
} from "../../packages/contract/src/events.ts";
import {
	type DeliveryId,
	type MachineId,
	newId,
} from "../../packages/contract/src/ids.ts";
import type { Machine, User } from "../../packages/contract/src/web-api.ts";
import type { Sha256 } from "../../packages/contract/src/workspaces.ts";
import {
	deterministicHumanMemberId,
	handleForHuman,
	type LocalNodeIdentity,
	userFromNodeIdentity,
} from "./identity.ts";
import type { MeshOp, MeshOpPayload } from "./ops.ts";
import { type ProjectedDelivery, projectDelivery } from "./projector.ts";
import type { MeshStore, StoredMeshPeer } from "./store.ts";

export interface MeshRoomBroadcaster {
	subscribe(deliveryId: DeliveryId, listener: () => void): () => void;
	notify(deliveryId: DeliveryId): void;
	registerCloser(closer: () => void): () => void;
	closeAll(): void;
}

export interface MeshWebApiContext {
	readonly store: MeshStore;
	readonly getLocalIdentity: () => LocalNodeIdentity;
	readonly getLocalMachine: () => Machine;
	readonly listAllMachines: () => readonly Machine[];
	readonly getMachineById: (id: MachineId) => Machine | undefined;
	readonly getPeerByMachineId: (id: MachineId) => StoredMeshPeer | undefined;
	readonly appendAndBroadcast: (
		deliveryId: DeliveryId,
		payload: MeshOpPayload,
	) => MeshOp;
	readonly ensureBlob: (sha256: Sha256) => Promise<boolean>;
	readonly broadcaster: MeshRoomBroadcaster;
	readonly syncAllPeers: () => Promise<void>;
	readonly connectPeerUrl: (url: string) => Promise<StoredMeshPeer | undefined>;
	readonly reprobeLocalPrograms: () => Promise<void>;
	readonly getMeshStatus: () => Record<string, unknown>;
}

export function createRoomBroadcaster(): MeshRoomBroadcaster {
	const listenersByRoom = new Map<DeliveryId, Set<() => void>>();
	const closers = new Set<() => void>();

	return {
		subscribe(deliveryId: DeliveryId, listener: () => void): () => void {
			let set = listenersByRoom.get(deliveryId);
			if (set === undefined) {
				set = new Set();
				listenersByRoom.set(deliveryId, set);
			}
			set.add(listener);
			return () => {
				set?.delete(listener);
				if (set?.size === 0) {
					listenersByRoom.delete(deliveryId);
				}
			};
		},
		notify(deliveryId: DeliveryId): void {
			const set = listenersByRoom.get(deliveryId);
			if (set === undefined) {
				return;
			}
			for (const listener of set) {
				listener();
			}
		},
		registerCloser(closer: () => void): () => void {
			closers.add(closer);
			return () => {
				closers.delete(closer);
			};
		},
		closeAll(): void {
			for (const closer of [...closers]) {
				closer();
			}
			closers.clear();
			listenersByRoom.clear();
		},
	};
}

export function apiFail(
	c: Context,
	status: ContentfulStatusCode,
	code: ApiErrorCode,
	message: string,
): Response {
	return c.json({ error: { code, message } }, status);
}

export function localUserOf(ctx: MeshWebApiContext): User {
	return userFromNodeIdentity(ctx.getLocalIdentity());
}

export function loadProjectedDelivery(
	ctx: MeshWebApiContext,
	deliveryId: DeliveryId,
): ProjectedDelivery | undefined {
	const ops = ctx.store.listOpsForDelivery(deliveryId);
	return projectDelivery(ops);
}

export function ensureLocalMemberSeat(
	ctx: MeshWebApiContext,
	deliveryId: DeliveryId,
	projected: ProjectedDelivery,
): { readonly member: HumanMember; readonly projected: ProjectedDelivery } {
	const identity = ctx.getLocalIdentity();
	const existing = projected.state.members.find(
		(member): member is HumanMember =>
			member.kind === "human" && member.userId === identity.userId,
	);
	if (existing !== undefined) {
		return { member: existing, projected };
	}

	const newMember: HumanMember = {
		id: deterministicHumanMemberId(deliveryId, identity.userId),
		kind: "human",
		userId: identity.userId,
		handle: handleForHuman(
			identity.userDisplayName,
			identity.userEmail,
			identity.userId,
		),
		displayName: identity.userDisplayName,
		role: "member",
	};
	ctx.appendAndBroadcast(deliveryId, {
		kind: "member.joined",
		member: newMember,
	});
	const refreshed = loadProjectedDelivery(ctx, deliveryId) ?? projected;
	const seated =
		refreshed.state.members.find(
			(member): member is HumanMember =>
				member.kind === "human" && member.userId === identity.userId,
		) ?? newMember;
	return { member: seated, projected: refreshed };
}

export function findMemberById(
	members: readonly Member[],
	id: string,
): Member | undefined {
	return members.find((member) => member.id === id);
}

export function newMeshInviteToken(): string {
	const chars =
		"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
	const bytes = crypto.getRandomValues(new Uint8Array(43));
	let suffix = "";
	for (const byte of bytes) {
		suffix += chars[byte % chars.length] ?? "a";
	}
	return `inv_${suffix}`;
}

export function listAllProjectedDeliveries(
	ctx: MeshWebApiContext,
): readonly ProjectedDelivery[] {
	const results: ProjectedDelivery[] = [];
	for (const deliveryId of ctx.store.listDeliveryIds()) {
		const projected = loadProjectedDelivery(ctx, deliveryId);
		if (projected !== undefined) {
			results.push(projected);
		}
	}
	return results.sort((left, right) =>
		right.delivery.createdAt.localeCompare(left.delivery.createdAt),
	);
}

export function newDeliveryId(): DeliveryId {
	return newId.delivery();
}
