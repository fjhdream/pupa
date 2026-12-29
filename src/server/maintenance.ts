import type { MaintenanceStore } from "./maintenance-store.ts";
import {
	type ObjectStore,
	promoteCommittedClaim,
} from "./modules/images/index.ts";
import type { Store } from "./store.ts";

const outboxRetentionMs = 24 * 60 * 60 * 1000;
const rateLimitRetentionMs = 2 * 60 * 60 * 1000;
const maintenanceLeaseName = "coordinator:reconcile";

export function resolveReconcileIntervalMs(
	graceMs: number,
	configuredMs?: number,
): number {
	if (configuredMs !== undefined) {
		return configuredMs;
	}
	if (graceMs >= 10_000) {
		return 2_000;
	}
	return Math.min(250, Math.max(30, Math.floor(graceMs / 6)));
}

export interface LeaderGate {
	shouldRunTick(nowMs: number): Promise<boolean>;
	release(): Promise<void>;
}

export function createLeaderGate({
	store,
	holderId,
	sweepMs,
	graceMs,
}: {
	store: Pick<
		MaintenanceStore,
		"tryAcquireMaintenanceLease" | "releaseMaintenanceLease"
	>;
	holderId: string;
	sweepMs: number;
	graceMs: number;
}): LeaderGate {
	const leaseTtlMs = Math.max(
		sweepMs * 3,
		Math.min(10_000, Math.floor(graceMs / 4)),
	);
	const followerBackoffMs = Math.max(sweepMs, Math.floor(leaseTtlMs / 2));
	let nextAttemptAtMs = 0;
	let acquiring: Promise<boolean> | undefined;

	return {
		shouldRunTick: async (nowMs) => {
			if (acquiring !== undefined || nowMs < nextAttemptAtMs) {
				return false;
			}
			const nowIso = new Date(nowMs).toISOString();
			const expiresAtIso = new Date(nowMs + leaseTtlMs).toISOString();
			acquiring = store.tryAcquireMaintenanceLease(
				maintenanceLeaseName,
				holderId,
				nowIso,
				expiresAtIso,
			);
			try {
				const won = await acquiring;
				nextAttemptAtMs = won ? 0 : nowMs + followerBackoffMs;
				return won;
			} finally {
				acquiring = undefined;
			}
		},
		release: async () => {
			// An acquire that commits after the delete would keep the lease.
			await acquiring?.catch(() => undefined);
			await store
				.releaseMaintenanceLease(maintenanceLeaseName, holderId)
				.catch(() => undefined);
		},
	};
}

export async function runMaintenanceCleanup({
	store,
	objectStore,
	nowMs,
	isStopping,
}: {
	store: Pick<
		Store,
		| "imageClaim"
		| "expiredImageClaims"
		| "deleteExpiredImageClaim"
		| "unpromotedCommittedImageClaims"
		| "updateImageClaimContent"
		| "updateImageClaimObjectKey"
		| "pruneProcessedOutbox"
		| "pruneExpiredSessions"
		| "pruneExpiredRateLimits"
	>;
	objectStore: ObjectStore;
	nowMs: number;
	isStopping: () => boolean;
}): Promise<void> {
	const nowIso = new Date(nowMs).toISOString();
	const expiredClaims = await store.expiredImageClaims(nowIso, 16);
	for (const claim of expiredClaims) {
		if (isStopping()) {
			break;
		}
		const deletedKey = await store.deleteExpiredImageClaim(
			claim.deliveryId,
			claim.id,
			nowIso,
		);
		if (deletedKey === undefined) {
			continue;
		}
		await objectStore.deleteObject(deletedKey).catch(() => undefined);
		const stagingKey = objectStore.stagingKey(claim.deliveryId, claim.id);
		if (deletedKey !== stagingKey) {
			await objectStore.deleteObject(stagingKey).catch(() => undefined);
		}
	}

	const unpromoted = await store.unpromotedCommittedImageClaims(16);
	for (const claim of unpromoted) {
		if (isStopping()) {
			break;
		}
		await promoteCommittedClaim({
			store,
			objectStore,
			deliveryId: claim.deliveryId,
			imageId: claim.id,
			stagingKey: claim.objectKey,
			sha256: claim.sha256,
		}).catch(() => undefined);
	}

	if (isStopping()) {
		return;
	}
	const outboxBeforeIso = new Date(nowMs - outboxRetentionMs).toISOString();
	await store.pruneProcessedOutbox(outboxBeforeIso, 500);
	if (isStopping()) {
		return;
	}
	await store.pruneExpiredSessions(nowIso, 500);
	if (isStopping()) {
		return;
	}
	const rateLimitBeforeIso = new Date(
		nowMs - rateLimitRetentionMs,
	).toISOString();
	await store.pruneExpiredRateLimits(rateLimitBeforeIso, 500);
}
