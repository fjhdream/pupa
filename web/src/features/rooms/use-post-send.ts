import { blankAsEmpty } from "@pupa/contract/blank-text.ts";
import {
	type DeliveryId,
	type MemberId,
	newClientMessageId,
	type UserId,
} from "@pupa/contract/ids.ts";
import type { Thinking } from "@pupa/contract/thinking.ts";
import type { PostMessageRequest } from "@pupa/contract/web-api.ts";
import {
	type RefObject,
	useEffect,
	useEffectEvent,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { api } from "../../api.ts";
import type { DraftImage } from "../attachments/index.ts";
import {
	composerDraftKey,
	type DraftDetails,
	draftStorage,
	type PendingPost,
	sameRetry,
	writeComposerDraft,
	writeDraftDetails,
} from "./composer-draft.ts";
import {
	afterFailure,
	restoredSend,
	type SendState,
	savedSend,
} from "./send-state.ts";
import type { useAttachmentDrafts } from "./use-attachment-drafts.ts";

type Reply = Awaited<ReturnType<typeof api.postMessage>>;

const inFlight = new Map<string, Promise<Reply>>();

/** Whether a message from this draft is still on its way, also from before the room was left. */
export function isPostUnderWay(draftKey: string) {
	return inFlight.has(draftKey);
}

/** Sends the message, and settles what became of it. `lock` is held from the first click to the answer. */
export function usePostSend({
	userId,
	deliveryId,
	selfId,
	saved,
	lock,
	text,
	thinking,
	overrides,
	attachments,
	onSent,
}: {
	userId: UserId;
	deliveryId: DeliveryId;
	selfId: MemberId | undefined;
	saved: DraftDetails;
	lock: RefObject<boolean>;
	text: string;
	thinking: NonNullable<PostMessageRequest["thinking"]>;
	overrides: ReadonlyMap<MemberId, Thinking>;
	attachments: ReturnType<typeof useAttachmentDrafts>;
	onSent: () => void;
}) {
	const draftKey = composerDraftKey(userId, deliveryId);
	const [restored] = useState(() => inFlight.get(draftKey));
	const [state, setState] = useState(() =>
		restoredSend(saved, restored !== undefined),
	);
	const mounted = useRef(false);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);

	const { draft } = attachments;
	const ready = draft.filter((item) => item.status === "ready");

	function save(next: SendState) {
		writeDraftDetails(draftStorage, draftKey, {
			files: attachments.saved(),
			overrides: Array.from(overrides, ([memberId, thinking]) => ({
				memberId,
				thinking,
			})),
			...savedSend(next),
		});
	}
	// biome-ignore lint/correctness/useExhaustiveDependencies: these are what save reads
	useLayoutEffect(() => save(state), [draftKey, draft, overrides, state]);

	const post = {
		body: blankAsEmpty(text),
		images: ready.filter((item) => !item.reused).map((item) => item.image.id),
		reusedImages: ready
			.filter((item) => item.reused)
			.map((item) => item.image.id),
		imageOrder: ready.map((item) => item.image.id),
		thinking: JSON.stringify(thinking),
	};
	const { pending } = savedSend(state);
	const unchanged =
		pending !== undefined &&
		sameRetry(pending, post) &&
		ready.length === draft.length;

	function settle(next: SendState) {
		lock.current = false;
		setState(next);
	}

	function check(last: PendingPost) {
		return api.postMessage(deliveryId, {
			body: "",
			checkOnly: true,
			clientMessageId: last.clientMessageId,
		});
	}

	function finish(result: Reply, sent: PendingPost | undefined) {
		if (!mounted.current) return;
		if (!result.ok) {
			settle(afterFailure(result.error, sent, post.imageOrder));
			return;
		}
		settle({ kind: "idle" });
		attachments.clearSent(ready);
		onSent();
	}

	const resume = useEffectEvent(async () => {
		const last = saved.pending;
		if (restored !== undefined) {
			finish(await restored, last);
			return;
		}
		if (last === undefined) return;
		// This is a lookup, never a replay of the user's assignment.
		const result = await check(last);
		if (!mounted.current) return;
		if (!result.ok) {
			const error = result.error.httpStatus === 404 ? null : result.error;
			settle({ kind: "uncertain", post: last, error });
		} else if (unchanged) {
			finish(result, last);
		} else {
			attachments.markReused(last.images);
			settle({ kind: "idle" });
		}
	});
	const readyToResume =
		!saved.pending || saved.pending.thinking === "[]" || selfId !== undefined;
	useEffect(() => {
		if (readyToResume) void resume();
	}, [readyToResume]);

	async function send() {
		if (lock.current) return;
		lock.current = true;
		setState({ kind: "sending", post: pending });
		let { images, reusedImages } = post;
		if (
			pending &&
			!unchanged &&
			images.some((id) => pending.images.includes(id))
		) {
			const previous = await check(pending);
			if (!mounted.current) return;
			if (previous.ok) {
				reusedImages = post.imageOrder.filter(
					(id) => reusedImages.includes(id) || pending.images.includes(id),
				);
				images = images.filter((id) => !pending.images.includes(id));
				attachments.markReused(pending.images);
			} else if (previous.error.httpStatus !== 404) {
				settle({ kind: "uncertain", post: pending, error: previous.error });
				return;
			}
		}
		const clientMessageId = unchanged
			? pending.clientMessageId
			: newClientMessageId();
		const current = { ...post, images, reusedImages, clientMessageId };
		const sending: SendState = { kind: "sending", post: current };
		setState(sending);
		// The room can be left before the next render saves this.
		save(sending);
		const reply = api.postMessage(deliveryId, {
			body: post.body,
			...(images.length > 0 ? { images } : {}),
			...(reusedImages.length > 0 ? { reusedImages } : {}),
			...(images.length && reusedImages.length
				? { imageOrder: post.imageOrder }
				: {}),
			...(thinking.length > 0 ? { thinking } : {}),
			clientMessageId,
		});
		inFlight.set(draftKey, reply);
		const result = await reply;
		inFlight.delete(draftKey);
		if (result.ok) {
			writeComposerDraft(draftStorage, userId, deliveryId, "");
			writeDraftDetails(draftStorage, draftKey, { files: [], overrides: [] });
		} else {
			save(afterFailure(result.error, current, current.imageOrder));
		}
		finish(result, current);
	}

	/** Takes a file out of the message, and drops the refusal that named it. */
	function remove(item: DraftImage) {
		if (lock.current) return;
		let sent = false;
		if (item.status === "ready") {
			const { id } = item.image;
			const refused =
				state.kind === "rejected" && state.rejection?.imageId === id;
			if (refused) setState({ kind: "idle" });
			sent = refused || pending?.images.includes(id) === true;
		}
		attachments.remove(item, sent);
	}

	return { state, unchanged, send, remove };
}
