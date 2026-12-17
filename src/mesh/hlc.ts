import { z } from "zod";

export const hlcTimestampSchema = z.object({
	wallMs: z.number().int().nonnegative(),
	logical: z.number().int().nonnegative(),
	nodeId: z.string().min(1).max(128),
});

export type HlcTimestamp = z.infer<typeof hlcTimestampSchema>;

export interface HybridLogicalClock {
	readonly nodeId: string;
	tick(): HlcTimestamp;
	receive(remote: HlcTimestamp): HlcTimestamp;
	snapshot(): HlcTimestamp;
}

const maxFutureDriftMs = 60_000;

export function compareHlc(left: HlcTimestamp, right: HlcTimestamp): number {
	if (left.wallMs !== right.wallMs) {
		return left.wallMs - right.wallMs;
	}
	if (left.logical !== right.logical) {
		return left.logical - right.logical;
	}
	if (left.nodeId === right.nodeId) {
		return 0;
	}
	return left.nodeId < right.nodeId ? -1 : 1;
}

export function formatHlc(ts: HlcTimestamp): string {
	return `${String(ts.wallMs).padStart(15, "0")}-${String(ts.logical).padStart(6, "0")}-${ts.nodeId}`;
}

export function createHybridLogicalClock(
	nodeId: string,
	options?: {
		readonly now?: () => number;
		readonly initial?: HlcTimestamp;
	},
): HybridLogicalClock {
	const now = options?.now ?? Date.now;
	let wallMs = options?.initial?.wallMs ?? 0;
	let logical = options?.initial?.logical ?? 0;

	return {
		nodeId,
		tick(): HlcTimestamp {
			const physical = Math.max(0, Math.floor(now()));
			if (physical > wallMs) {
				wallMs = physical;
				logical = 0;
			} else {
				logical += 1;
			}
			return { wallMs, logical, nodeId };
		},
		receive(remote: HlcTimestamp): HlcTimestamp {
			const physical = Math.max(0, Math.floor(now()));
			const clampedRemoteWall = Math.min(
				remote.wallMs,
				physical + maxFutureDriftMs,
			);
			const nextWall = Math.max(physical, wallMs, clampedRemoteWall);
			if (nextWall === wallMs && nextWall === clampedRemoteWall) {
				logical = Math.max(logical, remote.logical) + 1;
			} else if (nextWall === wallMs) {
				logical += 1;
			} else if (nextWall === clampedRemoteWall) {
				logical = remote.logical + 1;
			} else {
				logical = 0;
			}
			wallMs = nextWall;
			return { wallMs, logical, nodeId };
		},
		snapshot(): HlcTimestamp {
			return { wallMs, logical, nodeId };
		},
	};
}
