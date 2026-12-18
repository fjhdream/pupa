import { effectiveReviewStatus, type RoomState } from "@pupa/contract/room.ts";
import type { Delivery } from "@pupa/contract/web-api.ts";
import { t } from "./i18n.ts";

export type Review = NonNullable<Delivery["reviewStatus"]>;
export const reviewLabels = {
	get review() {
		return t("待确认", "In review");
	},
	get working() {
		return t("进行中", "In progress");
	},
	get final() {
		return t("已定稿", "Signed off");
	},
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
		return t(
			`${reviewLabels.final} · 第 ${editionNumber} 版`,
			`${reviewLabels.final} · Edition ${editionNumber}`,
		);
	}
	return reviewLabels[review];
}
