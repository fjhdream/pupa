import { effectiveReviewStatus, type RoomState } from "@pupa/contract/room.ts";
import type { Delivery } from "@pupa/contract/web-api.ts";

export type Review = NonNullable<Delivery["reviewStatus"]>;
export const reviewLabels = {
	review: "待确认",
	working: "进行中",
	final: "已定稿",
} satisfies Record<Review, string>;

// The directory is a snapshot. The open room stays current via the existing feed.
export function reviewOf(state: RoomState): Review {
	return effectiveReviewStatus(state);
}

export function formatReviewLabel(
	review: Review,
	editionNumber?: number,
): string {
	if (review === "final" && editionNumber !== undefined && editionNumber > 0) {
		return `${reviewLabels.final} · 第 ${editionNumber} 版`;
	}
	return reviewLabels[review];
}
