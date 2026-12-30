import type { ImageId } from "@pupa/contract/ids.ts";
import type { ClientError } from "../../diagnostics/http.ts";
import {
	attachmentRejection,
	type DraftDetails,
	type PendingPost,
} from "./composer-draft.ts";

/** One message on its way out. An unconfirmed post may have reached the room, a refused one has not. */
export type SendState =
	| { kind: "idle" }
	| { kind: "sending"; post?: PendingPost }
	| { kind: "uncertain"; post: PendingPost; error: ClientError | null }
	| {
			kind: "rejected";
			error: ClientError | null;
			rejection?: DraftDetails["rejection"];
	  };

/** Picks up what a reload or another room interrupted. A saved post is looked up first. */
export function restoredSend(
	{ pending, rejection }: Pick<DraftDetails, "pending" | "rejection">,
	underWay: boolean,
): SendState {
	if (underWay || pending !== undefined) {
		return { kind: "sending", post: pending };
	}
	return rejection === undefined
		? { kind: "idle" }
		: { kind: "rejected", error: null, rejection };
}

export function isUnconfirmed(error: ClientError) {
	return (
		error.kind !== "api" ||
		(error.httpStatus ?? 0) >= 500 ||
		error.httpStatus === 408
	);
}

export function afterFailure(
	error: ClientError,
	post: PendingPost | undefined,
	images: readonly ImageId[],
): SendState {
	return post !== undefined && isUnconfirmed(error)
		? { kind: "uncertain", post, error }
		: {
				kind: "rejected",
				error,
				rejection: attachmentRejection(error, images),
			};
}

/** What a reload must still know about the send. */
export function savedSend(
	state: SendState,
): Pick<DraftDetails, "pending" | "rejection"> {
	return {
		pending: "post" in state ? state.post : undefined,
		rejection: "rejection" in state ? state.rejection : undefined,
	};
}
