import { randomBytes } from "node:crypto";
import { openingFocus } from "../../../../packages/contract/src/context.ts";
import type {
	DeliveryId,
	OrgId,
} from "../../../../packages/contract/src/ids.ts";
import { newId } from "../../../../packages/contract/src/ids.ts";
import type {
	CreateDeliveryRequest,
	Delivery,
	User,
} from "../../../../packages/contract/src/web-api.ts";
import type { Logger } from "../../../runtime/log.ts";
import type { EventStream } from "../../event-stream.ts";
import { settledWithin } from "../../settled-within.ts";
import { type DeliveryRecord, StaleRoomLeaseError } from "../../store.ts";
import { disconnectGraceMs } from "../runs/index.ts";
import { foundDelivery } from "./decisions.ts";
import {
	planRecovery,
	type RecoveredRun,
	type RecoveryPlan,
} from "./recovery.ts";
import type { Rejection } from "./rejections.ts";
import { openRoom, type Room } from "./room.ts";
import type { RoomsStore } from "./store.ts";

export type CreatedDelivery =
	| { ok: true; delivery: Delivery }
	| { ok: false; kind: "rejected"; rejection: Rejection };

export type Rooms = {
	activate(id: DeliveryId): Promise<Room | undefined>;
	withRoom<T>(
		id: DeliveryId,
		work: (room: Room) => Promise<T>,
	): Promise<T | undefined>;
	peek(id: DeliveryId): Room | undefined;
	activeCount(): number;
	evictIdle(nowMs?: number): Promise<number>;
	create(
		user: User,
		request: CreateDeliveryRequest,
		org: { id: OrgId },
	): Promise<CreatedDelivery>;
	recoveries: { room: Room; run: RecoveredRun }[];
	graces: RecoveryPlan["grace"];
	close(): Promise<void>;
};

export const openRooms = async ({
	store,
	log,
	eventStream,
	onOutboxCommitted,
	holderId = `actor_${randomBytes(6).toString("hex")}`,
	graceMs = disconnectGraceMs,
	leaseTtlMs = 1_500,
	snapshotEveryEvents = 50,
	idleEvictMs = 60_000,
	evictSweepMs = 15_000,
	closeWaitMs = 5_000,
	reconcileStartup = true,
	now = () => Date.now(),
}: {
	store: RoomsStore;
	log: Logger;
	eventStream?: EventStream;
	onOutboxCommitted?: () => void;
	holderId?: string;
	graceMs?: number;
	leaseTtlMs?: number;
	snapshotEveryEvents?: number;
	idleEvictMs?: number;
	evictSweepMs?: number;
	closeWaitMs?: number;
	reconcileStartup?: boolean | "untracked";
	now?: () => number;
}): Promise<Rooms> => {
	const active = new Map<DeliveryId, Room>();
	const activating = new Map<DeliveryId, Promise<Room | undefined>>();
	const recoveries: Rooms["recoveries"] = [];
	const graces: Rooms["graces"] = [];

	async function openActive(delivery: DeliveryRecord): Promise<Room> {
		const room = await openRoom({
			store,
			delivery,
			holderId,
			eventStream,
			onOutboxCommitted,
			onEvict: () => {
				if (active.get(delivery.id) === room) active.delete(delivery.id);
			},
			leaseTtlMs,
			snapshotEveryEvents,
			now,
		});
		active.set(delivery.id, room);
		return room;
	}

	const activate = async (id: DeliveryId): Promise<Room | undefined> => {
		const warm = active.get(id);
		if (warm !== undefined) {
			await warm.sync();
			return active.get(id) === warm ? warm : activate(id);
		}
		let opening = activating.get(id);
		if (opening === undefined) {
			opening = (async () => {
				const delivery = await store.delivery(id);
				return delivery === undefined ? undefined : openActive(delivery);
			})().finally(() => {
				activating.delete(id);
			});
			activating.set(id, opening);
		}
		const opened = await opening;
		if (opened === undefined) return undefined;
		await opened.sync();
		return active.get(id) === opened ? opened : activate(id);
	};

	const withRoom = async <T>(
		id: DeliveryId,
		work: (room: Room) => Promise<T>,
	): Promise<T | undefined> => {
		for (let attempt = 0; ; attempt += 1) {
			const room = await activate(id);
			if (room === undefined) return undefined;
			try {
				return await room.use(() => work(room));
			} catch (error) {
				if (!(error instanceof StaleRoomLeaseError) || attempt > 0) throw error;
			}
		}
	};

	const evictIdle = async (nowMs = now()): Promise<number> => {
		let evicted = 0;
		for (const [id, room] of [...active.entries()]) {
			const idleSince = room.idleSince();
			if (idleSince === undefined || nowMs - idleSince < idleEvictMs) continue;
			active.delete(id);
			await room.passivate();
			evicted += 1;
		}
		return evicted;
	};

	const sweepTimer =
		evictSweepMs > 0
			? setInterval(() => {
					void evictIdle();
				}, evictSweepMs)
			: undefined;
	sweepTimer?.unref();

	if (reconcileStartup !== false) {
		const unfinishedIds = await store.deliveriesWithUnfinishedRuns();
		if (unfinishedIds.length > 0) {
			const trackedRuns =
				reconcileStartup === "untracked"
					? new Set([
							...(await store.unfinishedDurableRuns()).map((run) => run.id),
							...(await store.pendingOutboxRunIds()),
						])
					: undefined;
			const seenAt = new Map(await store.machineLastSeen());
			for (const deliveryId of unfinishedIds) {
				const room = await activate(deliveryId);
				if (room === undefined) continue;
				const currentState = room.state();
				const filteredState =
					trackedRuns === undefined
						? currentState
						: {
								...currentState,
								runs: new Map(
									[...currentState.runs.entries()].filter(
										([id]) => !trackedRuns.has(id),
									),
								),
							};
				const plan = planRecovery(
					filteredState,
					(machineId) => seenAt.get(machineId),
					now(),
					graceMs,
				);
				if (plan.events.length > 0) {
					await room.append(plan.events);
					log.info("runs.recovered", {
						deliveryId: room.delivery.id,
						kept: plan.adopt.length,
						finished: plan.events.filter(
							(event) => event.kind === "run.finished",
						).length,
					});
				}
				for (const run of plan.adopt) recoveries.push({ room, run });
				graces.push(...plan.grace);
				if (plan.adopt.length === 0) {
					active.delete(deliveryId);
					await room.passivate();
				}
			}
		}
	}

	return {
		recoveries,
		graces,
		activate,
		withRoom,
		peek: (id) => active.get(id),
		activeCount: () => active.size,
		evictIdle,
		create: async (user, request, org) => {
			const decision = foundDelivery(user);
			const id = newId.delivery();
			const delivery: DeliveryRecord = {
				id,
				title: request.title,
				brief: request.brief,
				ownerId: decision.id,
				createdAt: new Date(now()).toISOString(),
				orgId: org.id,
			};
			await store.insertDelivery(delivery);
			const room = await openActive(delivery);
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
							}),
						},
					],
				},
			]);
			log.info("delivery.created", {
				deliveryId: id,
				userId: user.id,
			});
			return {
				ok: true,
				delivery,
			};
		},
		close: async () => {
			if (sweepTimer !== undefined) clearInterval(sweepTimer);
			const current = [...active.values()];
			active.clear();
			// A turn that never ends costs its room the snapshot, not the shutdown.
			await settledWithin(
				Promise.all(current.map((room) => room.passivate())),
				closeWaitMs,
			);
		},
	};
};
