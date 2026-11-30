import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { openingFocus } from "../../packages/contract/src/context.ts";
import type { DeliveryId } from "../../packages/contract/src/ids.ts";
import { newId } from "../../packages/contract/src/ids.ts";
import type {
	CreateDeliveryRequest,
	Delivery,
	User,
} from "../../packages/contract/src/web-api.ts";
import type { Logger } from "../runtime/log.ts";
import {
	deliveryAsSeenBy,
	foundDelivery,
	planRecovery,
	type RecoveredRun,
	type RecoveryPlan,
	type Rejection,
} from "./decisions.ts";
import { disconnectGraceMs } from "./machines.ts";
import { openRoom, type Room } from "./room.ts";
import type { DeliveryRecord, Store } from "./store.ts";

export type CreatedDelivery =
	| { ok: true; delivery: Delivery }
	| { ok: false; kind: "rejected"; rejection: Rejection }
	| { ok: false; kind: "workspace_not_a_directory" };

export type Rooms = {
	get(id: DeliveryId): Room | undefined;
	create(user: User, request: CreateDeliveryRequest): Promise<CreatedDelivery>;
	recoveries: { room: Room; run: RecoveredRun }[];
	graces: RecoveryPlan["grace"];
};

export const openRooms = async ({
	dataDir,
	store,
	log,
	graceMs = disconnectGraceMs,
	now = () => Date.now(),
}: {
	dataDir: string;
	store: Store;
	log: Logger;
	graceMs?: number;
	now?: () => number;
}): Promise<Rooms> => {
	const rooms = new Map<DeliveryId, Room>();
	for (const delivery of await store.deliveries()) {
		rooms.set(delivery.id, await openRoom(store, delivery));
	}
	const seenAt = new Map(await store.machineLastSeen());
	const recoveries: Rooms["recoveries"] = [];
	const graces: Rooms["graces"] = [];
	for (const room of rooms.values()) {
		const plan = planRecovery(
			room.state(),
			(machineId) => seenAt.get(machineId),
			now(),
			graceMs,
		);
		if (plan.events.length > 0) {
			await room.append(plan.events);
			log.info("runs.recovered", {
				deliveryId: room.delivery.id,
				kept: plan.adopt.length,
				finished: plan.events.length - plan.adopt.length,
			});
		}
		for (const run of plan.adopt) recoveries.push({ room, run });
		graces.push(...plan.grace);
	}

	const workspaceFor = (id: DeliveryId, requested: string | null) => {
		if (requested === null) {
			const dir = join(dataDir, "workspaces", id);
			mkdirSync(dir, { recursive: true });
			const started = spawnSync("git", ["init", "--quiet"], { cwd: dir });
			if (started.status !== 0) {
				log.info("workspace.not_a_repository", { deliveryId: id });
			}
			return dir;
		}
		if (!isAbsolute(requested)) return undefined;
		try {
			const real = realpathSync.native(requested);
			return statSync(real).isDirectory() ? real : undefined;
		} catch {
			return undefined;
		}
	};

	return {
		recoveries,
		graces,
		get: (id) => rooms.get(id),
		create: async (user, request) => {
			const decision = foundDelivery(user, request);
			if (!decision.ok) {
				return { ok: false, kind: "rejected", rejection: decision.rejection };
			}
			const id = newId.delivery();
			const workspaceDir = workspaceFor(id, request.workspaceDir);
			if (workspaceDir === undefined) {
				return { ok: false, kind: "workspace_not_a_directory" };
			}
			const delivery: DeliveryRecord = {
				id,
				title: request.title,
				brief: request.brief,
				workspaceDir,
				ownerId: decision.id,
				createdAt: new Date().toISOString(),
			};
			const room = await store.transaction(id, async () => {
				await store.insertDelivery(delivery);
				const room = await openRoom(store, delivery);
				await room.append([
					...decision.events,
					{
						kind: "context.patched",
						authorId: decision.id,
						patches: [
							{
								op: "set",
								field: "focus",
								value: openingFocus({
									title: request.title,
									brief: request.brief,
									workspaceDir:
										request.workspaceDir === null ? null : workspaceDir,
								}),
							},
						],
					},
				]);
				return room;
			});
			rooms.set(id, room);
			log.info("delivery.created", {
				deliveryId: id,
				userId: user.id,
				workspaceDir,
			});
			return { ok: true, delivery: deliveryAsSeenBy(user, delivery) };
		},
	};
};
