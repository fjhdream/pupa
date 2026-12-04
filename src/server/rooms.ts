import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { openingFocus } from "../../packages/contract/src/context.ts";
import type { DeliveryId, OrgId } from "../../packages/contract/src/ids.ts";
import { newId } from "../../packages/contract/src/ids.ts";
import type {
	CreateDeliveryRequest,
	Delivery,
	User,
} from "../../packages/contract/src/web-api.ts";
import type { Logger } from "../runtime/log.ts";
import { lookUpDirectory } from "../runtime/workspace-path.ts";
import {
	deliveryAsSeenBy,
	foundDelivery,
	planRecovery,
	type RecoveredRun,
	type RecoveryPlan,
	type Rejection,
} from "./decisions.ts";
import type { EventStream } from "./event-stream.ts";
import { disconnectGraceMs } from "./machines.ts";
import { openRoom, type Room } from "./room.ts";
import {
	type DeliveryRecord,
	StaleRoomLeaseError,
	type Store,
} from "./store.ts";

export type CreatedDelivery =
	| { ok: true; delivery: Delivery }
	| { ok: false; kind: "rejected"; rejection: Rejection }
	| { ok: false; kind: "workspace_not_a_directory" };

export type Rooms = {
	activate(id: DeliveryId): Promise<Room | undefined>;
	withRoom<T>(
		id: DeliveryId,
		work: (room: Room) => Promise<T>,
	): Promise<T | undefined>;
	peek(id: DeliveryId): Room | undefined;
	activeCount(): number;
	evictIdle(nowMs?: number): Promise<number>;
	// mayChooseWorkspace is orgs.ts's chooseServerWorkspace in that org.
	create(
		user: User,
		request: CreateDeliveryRequest,
		org: { id: OrgId; mayChooseWorkspace: boolean },
	): Promise<CreatedDelivery>;
	recoveries: { room: Room; run: RecoveredRun }[];
	graces: RecoveryPlan["grace"];
	close(): Promise<void>;
};

export const openRooms = async ({
	dataDir,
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
	reconcileStartup = true,
	now = () => Date.now(),
	resolveElsewhere,
}: {
	dataDir: string;
	store: Store;
	log: Logger;
	eventStream?: EventStream;
	onOutboxCommitted?: () => void;
	holderId?: string;
	graceMs?: number;
	leaseTtlMs?: number;
	snapshotEveryEvents?: number;
	idleEvictMs?: number;
	evictSweepMs?: number;
	reconcileStartup?: boolean | "untracked";
	now?: () => number;
	// A path this process cannot see may still be a directory on a computer
	// the person has connected. Absent means only this process is asked.
	resolveElsewhere?: (
		user: User,
		requested: string,
	) => Promise<string | undefined>;
}): Promise<Rooms> => {
	const active = new Map<DeliveryId, Room>();
	const activating = new Map<DeliveryId, Promise<Room | undefined>>();
	const recoveries: Rooms["recoveries"] = [];
	const graces: Rooms["graces"] = [];

	const removeActor = (id: DeliveryId, target?: Room) => {
		const existing = active.get(id);
		if (
			existing !== undefined &&
			(target === undefined || existing === target)
		) {
			active.delete(id);
		}
	};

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
				if (delivery === undefined) return undefined;
				let actor: Room | undefined;
				actor = await openRoom({
					store,
					delivery,
					holderId,
					eventStream,
					onOutboxCommitted,
					onEvict: () => removeActor(id, actor),
					leaseTtlMs,
					snapshotEveryEvents,
					now,
				});
				active.set(id, actor);
				return actor;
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
		for (let attempt = 0; attempt < 2; attempt += 1) {
			const room = await activate(id);
			if (room === undefined) return undefined;
			try {
				return await work(room);
			} catch (error) {
				if (error instanceof StaleRoomLeaseError && attempt === 0) {
					removeActor(id, room);
					continue;
				}
				throw error;
			}
		}
		return undefined;
	};

	const evictIdle = async (nowMs = now()): Promise<number> => {
		let evicted = 0;
		for (const [id, room] of [...active.entries()]) {
			if (room.isBusy()) continue;
			if (nowMs - room.lastUsedAt() < idleEvictMs) continue;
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
						finished: plan.events.length - plan.adopt.length,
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

	const workspaceFor = async (
		id: DeliveryId,
		requested: string | null,
		user: User,
	) => {
		if (requested === null) {
			const dir = join(dataDir, "workspaces", id);
			mkdirSync(dir, { recursive: true });
			const started = spawnSync("git", ["init", "--quiet"], { cwd: dir });
			if (started.status !== 0) {
				log.info("workspace.not_a_repository", { deliveryId: id });
			}
			return dir;
		}
		const looked = lookUpDirectory(requested);
		if (looked.kind === "directory") return looked.path;
		// A file, or a path that is not absolute, is refused here. Only a path
		// this process cannot see is taken to a connected computer.
		if (looked.kind !== "missing" || resolveElsewhere === undefined) {
			return undefined;
		}
		return resolveElsewhere(user, requested);
	};

	return {
		recoveries,
		graces,
		activate,
		withRoom,
		peek: (id) => active.get(id),
		activeCount: () => active.size,
		evictIdle,
		create: async (user, request, org) => {
			const decision = foundDelivery(user, request, org.mayChooseWorkspace);
			if (!decision.ok) {
				return { ok: false, kind: "rejected", rejection: decision.rejection };
			}
			const id = newId.delivery();
			const workspaceDir = await workspaceFor(id, request.workspaceDir, user);
			if (workspaceDir === undefined) {
				return { ok: false, kind: "workspace_not_a_directory" };
			}
			const delivery: DeliveryRecord = {
				id,
				title: request.title,
				brief: request.brief,
				workspaceDir,
				ownerId: decision.id,
				createdAt: new Date(now()).toISOString(),
				orgId: org.id,
			};
			await store.insertDelivery(delivery);
			let actor: Room | undefined;
			actor = await openRoom({
				store,
				delivery,
				holderId,
				eventStream,
				onOutboxCommitted,
				onEvict: () => removeActor(id, actor),
				leaseTtlMs,
				snapshotEveryEvents,
				now,
			});
			active.set(id, actor);
			await actor.append([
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
			log.info("delivery.created", {
				deliveryId: id,
				userId: user.id,
				workspaceDir,
			});
			return {
				ok: true,
				delivery: deliveryAsSeenBy(org.mayChooseWorkspace, delivery),
			};
		},
		close: async () => {
			if (sweepTimer !== undefined) clearInterval(sweepTimer);
			const current = [...active.values()];
			active.clear();
			await Promise.all(current.map((room) => room.passivate()));
		},
	};
};
