import { z } from "zod";
import type { StoreSql } from "./store.ts";

export interface RateLimitInput {
	key: string;
	windowStartIso: string;
	max: number;
}

export interface RateLimitResult {
	allowed: boolean;
	count: number;
}

export interface MaintenanceStore {
	ping(): Promise<void>;
	tryAcquireMaintenanceLease(
		name: string,
		holderId: string,
		nowIso: string,
		expiresAtIso: string,
	): Promise<boolean>;
	releaseMaintenanceLease(name: string, holderId: string): Promise<void>;
	pruneProcessedOutbox(beforeIso: string, limit: number): Promise<number>;
	pruneExpiredSessions(nowIso: string, limit: number): Promise<number>;
	consumeRateLimit(input: RateLimitInput): Promise<RateLimitResult>;
	pruneExpiredRateLimits(beforeIso: string, limit: number): Promise<number>;
}

const CountRow = z.object({ count: z.coerce.number().int().nonnegative() });

export function maintenanceStoreOver({
	query,
	one,
	changed,
}: StoreSql): MaintenanceStore {
	return {
		ping: async () => {
			await query("SELECT 1");
		},
		tryAcquireMaintenanceLease: (name, holderId, nowIso, expiresAtIso) =>
			changed(
				`INSERT INTO maintenance_leases (name, holder_id, expires_at)
				VALUES ($1, $2, $3)
				ON CONFLICT (name) DO UPDATE
				SET holder_id = EXCLUDED.holder_id,
					expires_at = EXCLUDED.expires_at
				WHERE maintenance_leases.holder_id = EXCLUDED.holder_id
				   OR maintenance_leases.expires_at <= $4`,
				[name, holderId, expiresAtIso, nowIso],
			),
		releaseMaintenanceLease: async (name, holderId) => {
			await query(
				"DELETE FROM maintenance_leases WHERE name = $1 AND holder_id = $2",
				[name, holderId],
			);
		},
		pruneProcessedOutbox: async (beforeIso, limit) => {
			if (limit <= 0) return 0;
			const result = await query(
				`WITH doomed AS (
					SELECT id
					FROM outbox
					WHERE processed_at IS NOT NULL AND processed_at <= $1
					ORDER BY processed_at ASC
					LIMIT $2
				)
				DELETE FROM outbox
				USING doomed
				WHERE outbox.id = doomed.id`,
				[beforeIso, limit],
			);
			return result.changes;
		},
		pruneExpiredSessions: async (nowIso, limit) => {
			if (limit <= 0) return 0;
			const result = await query(
				`WITH doomed AS (
					SELECT token_hash
					FROM sessions
					WHERE expires_at <= $1
					ORDER BY expires_at ASC
					LIMIT $2
				)
				DELETE FROM sessions
				USING doomed
				WHERE sessions.token_hash = doomed.token_hash`,
				[nowIso, limit],
			);
			return result.changes;
		},
		consumeRateLimit: async ({ key, windowStartIso, max }) => {
			const row = await one(
				`INSERT INTO rate_limits (bucket_key, window_start, count)
				VALUES ($1, $2, 1)
				ON CONFLICT (bucket_key) DO UPDATE
				SET count = CASE
						WHEN rate_limits.window_start = EXCLUDED.window_start
							THEN LEAST(rate_limits.count + 1, $3 + 1)
						ELSE 1
					END,
					window_start = EXCLUDED.window_start
				RETURNING count`,
				[key, windowStartIso, max],
				(item) => CountRow.parse(item),
			);
			const count = row?.count ?? 1;
			return { allowed: count <= max, count };
		},
		pruneExpiredRateLimits: async (beforeIso, limit) => {
			if (limit <= 0) return 0;
			const result = await query(
				`WITH doomed AS (
					SELECT bucket_key
					FROM rate_limits
					WHERE window_start < $1
					ORDER BY window_start ASC
					LIMIT $2
				)
				DELETE FROM rate_limits
				USING doomed
				WHERE rate_limits.bucket_key = doomed.bucket_key`,
				[beforeIso, limit],
			);
			return result.changes;
		},
	};
}
