import type { RoomArtifactRecord, RoomState } from "@pupa/contract/room.ts";
import type { Delivery } from "@pupa/contract/web-api.ts";

export type Review = NonNullable<Delivery["reviewStatus"]>;
export const reviewLabels = {
	review: "待确认",
	working: "进行中",
	final: "已定稿",
} satisfies Record<Review, string>;

// The directory is a snapshot. The open room stays current via the existing feed.
export function reviewOf(
	latest: readonly RoomArtifactRecord[],
	accepted: RoomState["acceptedArtifacts"],
): Review {
	if (!latest.length) return "working";
	return latest.every(
		(item) => accepted.get(item.lineageKey)?.artifactId === item.id,
	)
		? "final"
		: "review";
}
