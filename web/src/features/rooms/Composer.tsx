import { blankAsEmpty } from "@pupa/contract/blank-text.ts";
import type { AttachmentDescriptor } from "@pupa/contract/delivery-plan.ts";
import type { Member } from "@pupa/contract/events.ts";
import {
	type DeliveryId,
	type MemberId,
	newClientMessageId,
	type UserId,
} from "@pupa/contract/ids.ts";
import {
	attachmentAcceptAttribute,
	attachmentLimits,
	cleanImageName,
	isImageMediaType,
	type MessageImage,
	maxBytesForMediaType,
	normalizeAttachmentMediaType,
} from "@pupa/contract/images.ts";
import type { Thinking } from "@pupa/contract/thinking.ts";
import {
	type ClipboardEvent,
	type DragEvent,
	type FormEvent,
	type KeyboardEvent,
	useCallback,
	useEffect,
	useEffectEvent,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";

import type { BlockedAgents } from "../../agent-readiness.ts";
import { api, type ClientError } from "../../api.ts";
import { CopyDiagnosticsAction } from "../../diagnostics/index.ts";
import { t } from "../../i18n.ts";
import { ImageIcon, SendIcon, Spinner } from "../../icons.tsx";
import { AttachTray, type DraftImage } from "../attachments/index.ts";
import {
	agentMentions,
	MentionMenu,
	MentionSettings,
} from "./ComposerMentions.tsx";
import {
	type AttachmentError,
	attachmentErrorText,
	attachmentRejection,
	composerDraftKey,
	draftCanSend,
	draftStatus,
	type PendingPost,
	placeholderFor,
	readComposerDraft,
	readDraftDetails,
	sameRetry,
	unsentDrafts,
	writeComposerDraft,
	writeDraftDetails,
} from "./composer-draft.ts";
import {
	firstMentionBlock,
	previewImageMentionBlock,
} from "./mention-block.ts";
import {
	type Dismissal,
	insertMention,
	mentionQueryAt,
	stillDismissed,
	suggestMembers,
} from "./mention-query.ts";

const safariCompositionKeyCode = 229;

const isComposing = (event: KeyboardEvent) =>
	event.nativeEvent.isComposing || event.keyCode === safariCompositionKeyCode;

const revokeUrl = (url: string | null) => {
	if (url?.startsWith("blob:")) URL.revokeObjectURL(url);
};

const filesOf = (data: DataTransfer | null) =>
	[...(data?.files ?? [])].filter((file) => file.size >= 0);

// Accessing sessionStorage itself can throw. Resolve it inside the draft helpers' try blocks.
const draftStorage = {
	getItem(key: string) {
		return sessionStorage.getItem(key);
	},
	setItem(key: string, value: string) {
		sessionStorage.setItem(key, value);
	},
	removeItem(key: string) {
		sessionStorage.removeItem(key);
	},
};

const inFlight = new Map<string, ReturnType<typeof api.postMessage>>();

function isUnconfirmed(error: ClientError) {
	return (
		error.kind !== "api" ||
		(error.httpStatus ?? 0) >= 500 ||
		error.httpStatus === 408
	);
}

export function Composer({
	userId,
	deliveryId,
	selfId,
	members,
	blocked,
	citedAttachment,
	onSendingChange,
}: {
	userId: UserId;
	deliveryId: DeliveryId;
	selfId: MemberId | undefined;
	members: readonly Member[];
	blocked: BlockedAgents;
	citedAttachment?: { seq: number; image: MessageImage } | null;
	onSendingChange?: (sending: boolean) => void;
}) {
	const menuId = useId();
	const field = useRef<HTMLTextAreaElement>(null);
	const picker = useRef<HTMLInputElement>(null);
	const submitButton = useRef<HTMLButtonElement>(null);
	const pendingCaret = useRef<number | null>(null);
	const dragDepth = useRef(0);
	const [text, setText] = useState(() =>
		readComposerDraft(draftStorage, userId, deliveryId),
	);
	const [caret, setCaret] = useState(0);
	const [focused, setFocused] = useState(false);
	const [dismissed, setDismissed] = useState<Dismissal | null>(null);
	const [highlight, setHighlight] = useState(0);
	const draftKey = composerDraftKey(userId, deliveryId);
	const [saved] = useState(() => readDraftDetails(draftStorage, draftKey));
	const [pending, setPending] = useState(saved.pending);
	const [rejection, setRejection] = useState(saved.rejection);
	const [restored] = useState(() => inFlight.get(draftKey));
	const [sending, setSending] = useState(Boolean(restored || saved.pending));
	const [slow, setSlow] = useState(false);
	const sendingRef = useRef(sending);
	const [error, setError] = useState<ClientError | null>(null);
	const [draft, setDraft] = useState<DraftImage[]>(() =>
		saved.files.map((file) => {
			const key = crypto.randomUUID();
			if (!("image" in file)) {
				return { ...file, key, url: null, status: "interrupted" };
			}
			const { image, reused } = file;
			return {
				...image,
				key,
				image,
				reused,
				status: "ready",
				url:
					reused && isImageMediaType(image.mediaType)
						? api.imageUrl(deliveryId, image.id)
						: null,
			};
		}),
	);
	const drafts = useRef(draft);
	const [attachmentProblem, setAttachmentProblem] =
		useState<AttachmentError | null>(null);
	const [dragging, setDragging] = useState(false);
	const [overrides, setOverrides] = useState<ReadonlyMap<MemberId, Thinking>>(
		() =>
			new Map(
				saved.overrides.map(({ memberId, thinking }) => [memberId, thinking]),
			),
	);

	const replace = (next: DraftImage[]) => {
		drafts.current = next;
		setDraft(next);
	};

	const { adjustable, changedThinking } = agentMentions(
		text,
		members,
		overrides,
	);
	const query = mentionQueryAt(text, caret);
	const suggestions =
		sending || !focused || query === null || stillDismissed(query, dismissed)
			? []
			: suggestMembers(members, query.query, selfId);
	const exactBlocked = suggestions.some(
		(member) => member.handle === query?.query && blocked.has(member.id),
	);
	const open = exactBlocked
		? []
		: suggestions.filter((member) => !blocked.has(member.id));
	const closed = suggestions.filter((member) => blocked.has(member.id));
	const activeIndex = Math.min(highlight, open.length - 1);
	const active = open[activeIndex];
	const activeId = active && `${menuId}-${active.id}`;
	useLayoutEffect(() => {
		if (!activeId) return;
		document
			.getElementById(activeId)
			?.scrollIntoView({ block: "nearest", inline: "nearest" });
	}, [activeId]);
	const ready = draft.filter((item) => item.status === "ready");
	const uploading = draft.some((item) => item.status === "uploading");
	const failed = draft.some(
		(item) => item.status === "failed" || item.status === "interrupted",
	);
	const activeAttachments: AttachmentDescriptor[] = draft
		.filter((item) => item.status !== "failed")
		.map((item) =>
			item.status === "ready"
				? item.image
				: {
						id: item.key,
						name: item.name,
						mediaType: item.mediaType,
						bytes: item.bytes,
					},
		);
	const block =
		activeAttachments.length > 0
			? previewImageMentionBlock(text, members, blocked, activeAttachments)
			: firstMentionBlock(text, members, blocked);
	const rejected = ready.find((item) => item.image.id === rejection?.imageId);
	const canSend = draftCanSend({
		text,
		ready: ready.length,
		uploading,
		failed,
		sending,
		blocked: block !== null || rejected !== undefined,
	});

	useEffect(() => {
		field.current?.focus();
		return () => {
			for (const item of drafts.current) {
				if (item.status === "uploading") item.abort.abort();
				revokeUrl(item.url);
			}
		};
	}, []);

	const details = useCallback(
		(items: DraftImage[], post?: PendingPost) => ({
			files: items.map((item) =>
				item.status === "ready"
					? { image: item.image, reused: item.reused }
					: { name: item.name, mediaType: item.mediaType, bytes: item.bytes },
			),
			overrides: Array.from(overrides, ([memberId, thinking]) => ({
				memberId,
				thinking,
			})),
			pending: post,
			rejection,
		}),
		[overrides, rejection],
	);
	useLayoutEffect(() => {
		writeComposerDraft(draftStorage, userId, deliveryId, text);
	}, [userId, deliveryId, text]);

	useLayoutEffect(() => {
		writeDraftDetails(draftStorage, draftKey, details(draft, pending));
	}, [draftKey, details, draft, pending]);

	useLayoutEffect(() => {
		onSendingChange?.(sending);
		if (!sending) {
			setSlow(false);
			return;
		}
		const timer = window.setTimeout(() => setSlow(true), 200);
		return () => window.clearTimeout(timer);
	}, [sending, onSendingChange]);

	useEffect(() => {
		if (citedAttachment == null || sendingRef.current) return;
		const { image } = citedAttachment;
		if (
			drafts.current.some(
				(item) => item.status === "ready" && item.image.id === image.id,
			)
		) {
			field.current?.focus();
			return;
		}
		if (drafts.current.length >= attachmentLimits.maxCount) {
			setAttachmentProblem("count");
			return;
		}
		setAttachmentProblem(null);
		const next: DraftImage[] = [
			...drafts.current,
			{
				key: crypto.randomUUID(),
				name: image.name,
				mediaType: image.mediaType,
				bytes: image.bytes,
				url: isImageMediaType(image.mediaType)
					? api.imageUrl(deliveryId, image.id)
					: null,
				status: "ready",
				image,
				reused: true,
			},
		];
		drafts.current = next;
		setDraft(next);
		field.current?.focus();
	}, [citedAttachment, deliveryId]);

	useLayoutEffect(() => {
		const element = field.current;
		if (element === null) return;
		element.style.height = "auto";
		element.style.height = `${element.scrollHeight}px`;
		if (pendingCaret.current !== null) {
			element.setSelectionRange(pendingCaret.current, pendingCaret.current);
			pendingCaret.current = null;
		}
	});

	const upload = async (item: Extract<DraftImage, { status: "uploading" }>) => {
		const result = await api.uploadImage(
			deliveryId,
			item.file,
			item.abort.signal,
		);
		if (
			item.abort.signal.aborted ||
			!drafts.current.some((existing) => existing.key === item.key)
		) {
			revokeUrl(item.url);
			if (result.ok) void api.deleteImage(deliveryId, result.value.image.id);
			return;
		}
		if (!result.ok) {
			replace(
				drafts.current.map((existing) =>
					existing.key === item.key
						? {
								key: item.key,
								name: item.name,
								mediaType: item.mediaType,
								bytes: item.bytes,
								url: item.url,
								status: "failed",
								error: result.error,
								file: item.file,
							}
						: existing,
				),
			);
			return;
		}
		replace(
			drafts.current.map((existing) =>
				existing.key === item.key
					? {
							key: item.key,
							name: result.value.image.name,
							mediaType: result.value.image.mediaType,
							bytes: result.value.image.bytes,
							url: item.url,
							status: "ready",
							image: result.value.image,
						}
					: existing,
			),
		);
	};

	const addFiles = (files: readonly File[]) => {
		if (sendingRef.current) return;
		let taken = drafts.current.length;
		let problem: AttachmentError | undefined;
		const starting: Extract<DraftImage, { status: "uploading" }>[] = [];
		for (const file of files) {
			const mediaType = normalizeAttachmentMediaType(file.type, file.name);
			const name = file.name.trim() === "" ? "" : cleanImageName(file.name);
			if (taken >= attachmentLimits.maxCount) {
				problem ??= "count";
				continue;
			}
			if (mediaType === undefined || file.size <= 0) {
				problem ??= {
					name,
					image: mediaType === undefined || isImageMediaType(mediaType),
				};
				continue;
			}
			const maxBytes = maxBytesForMediaType(mediaType);
			if (file.size > maxBytes) {
				problem ??= { name, image: isImageMediaType(mediaType), maxBytes };
				continue;
			}
			taken += 1;
			starting.push({
				key: crypto.randomUUID(),
				name,
				mediaType,
				bytes: file.size,
				url: isImageMediaType(mediaType) ? URL.createObjectURL(file) : null,
				status: "uploading",
				file,
				abort: new AbortController(),
			});
		}
		setAttachmentProblem(problem ?? null);
		if (starting.length === 0) return;
		replace([...drafts.current, ...starting]);
		for (const item of starting) void upload(item);
	};

	const removeDraft = (item: DraftImage) => {
		if (sendingRef.current) return;
		if (item === rejected) {
			setRejection(undefined);
			setError(null);
		}
		replace(drafts.current.filter((existing) => existing.key !== item.key));
		revokeUrl(item.url);
		if (item.status === "uploading") item.abort.abort();
		if (
			item.status === "ready" &&
			item !== rejected &&
			item.reused !== true &&
			!pending?.images.includes(item.image.id)
		) {
			void api.deleteImage(deliveryId, item.image.id);
		}
	};

	const retry = (item: Extract<DraftImage, { status: "failed" }>) => {
		if (sendingRef.current) return;
		const next: Extract<DraftImage, { status: "uploading" }> = {
			key: item.key,
			name: item.name,
			mediaType: item.mediaType,
			bytes: item.bytes,
			url: item.url,
			status: "uploading",
			file: item.file,
			abort: new AbortController(),
		};
		replace(
			drafts.current.map((existing) =>
				existing.key === item.key ? next : existing,
			),
		);
		void upload(next);
	};

	const choose = (member: Member) => {
		if (query === null) return;
		const next = insertMention(text, query, member.handle);
		pendingCaret.current = next.caret;
		setText(next.text);
		setCaret(next.caret);
		setHighlight(0);
	};

	const post = {
		body: blankAsEmpty(text),
		images: ready
			.filter((item) => item.reused !== true)
			.map((item) => item.image.id),
		reusedImages: ready
			.filter((item) => item.reused === true)
			.map((item) => item.image.id),
		imageOrder: ready.map((item) => item.image.id),
		thinking: JSON.stringify(changedThinking),
	};
	const unchanged =
		pending !== undefined && sameRetry(pending, post) && !uploading && !failed;
	const uncertain = pending !== undefined && !sending;
	const sendLabel = sending
		? t("正在发送", "Sending")
		: uncertain
			? unchanged
				? t("原样重试", "Retry unchanged")
				: t("发送新消息", "Send as new")
			: t("发送", "Send");

	function check(last: PendingPost) {
		return api.postMessage(deliveryId, {
			body: "",
			checkOnly: true,
			clientMessageId: last.clientMessageId,
		});
	}
	function finish(result: Awaited<ReturnType<typeof api.postMessage>>) {
		if (!field.current) return;
		sendingRef.current = false;
		setSending(false);
		if (!result.ok) {
			if (!isUnconfirmed(result.error)) setPending(undefined);
			setRejection(attachmentRejection(result.error, post.imageOrder));
			setError(result.error);
			return;
		}
		setPending(undefined);
		setError(null);
		setOverrides(new Map());
		const sentKeys = new Set(ready.map((item) => item.key));
		for (const item of drafts.current) {
			if (sentKeys.has(item.key)) revokeUrl(item.url);
		}
		replace(unsentDrafts(drafts.current, sentKeys));
		setText("");
		setCaret(0);
		setDismissed(null);
		setAttachmentProblem(null);
	}

	function reuseConfirmed(last: PendingPost) {
		replace(
			drafts.current.map((item) =>
				item.status === "ready" && last.images.includes(item.image.id)
					? { ...item, reused: true }
					: item,
			),
		);
	}
	const resume = useEffectEvent(() => {
		if (restored) {
			void restored.then(finish);
		} else if (saved.pending) {
			const last = saved.pending;
			// This is a lookup, never a replay of the user's assignment.
			void check(last).then((result) => {
				if (!field.current) return;
				if (result.ok) {
					if (unchanged) return finish(result);
					reuseConfirmed(last);
					setPending(undefined);
				}
				sendingRef.current = false;
				setSending(false);
				if (!result.ok && result.error.httpStatus !== 404) {
					setError(result.error);
				}
			});
		}
	});
	const readyToResume =
		!saved.pending || saved.pending.thinking === "[]" || selfId !== undefined;
	useEffect(() => {
		if (readyToResume) resume();
	}, [readyToResume]);

	const send = async () => {
		if (!canSend || sendingRef.current) return;
		sendingRef.current = true;
		setSending(true);
		setError(null);
		let { body, images, reusedImages, imageOrder } = post;
		if (
			pending &&
			!unchanged &&
			images.some((id) => pending.images.includes(id))
		) {
			const previous = await check(pending);
			if (!field.current) return;
			if (previous.ok) {
				reusedImages = imageOrder.filter(
					(id) => reusedImages.includes(id) || pending.images.includes(id),
				);
				images = images.filter((id) => !pending.images.includes(id));
				reuseConfirmed(pending);
			} else if (previous.error.httpStatus !== 404) {
				sendingRef.current = false;
				setSending(false);
				setError(previous.error);
				return;
			}
		}
		const clientMessageId = unchanged
			? pending.clientMessageId
			: newClientMessageId();
		const current = { ...post, images, reusedImages, clientMessageId };
		setPending(current);
		const snapshot = details(drafts.current);
		writeDraftDetails(draftStorage, draftKey, {
			...snapshot,
			pending: current,
		});
		const reply = api.postMessage(deliveryId, {
			body,
			...(images.length > 0 ? { images } : {}),
			...(reusedImages.length > 0 ? { reusedImages } : {}),
			...(images.length && reusedImages.length ? { imageOrder } : {}),
			...(changedThinking.length > 0 ? { thinking: changedThinking } : {}),
			clientMessageId,
		});
		inFlight.set(draftKey, reply);
		const result = await reply;
		inFlight.delete(draftKey);
		if (result.ok) {
			writeComposerDraft(draftStorage, userId, deliveryId, "");
			writeDraftDetails(draftStorage, draftKey, { files: [], overrides: [] });
		} else if (!isUnconfirmed(result.error)) {
			writeDraftDetails(draftStorage, draftKey, {
				...snapshot,
				rejection: attachmentRejection(result.error, current.imageOrder),
			});
		}
		finish(result);
	};

	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (isComposing(event)) return;
		if (
			(event.key === "Escape" ||
				(!event.shiftKey &&
					!active &&
					(event.key === "Enter" || event.key === "Tab"))) &&
			query &&
			suggestions.length > 0
		) {
			event.preventDefault();
			event.stopPropagation();
			setDismissed({ start: query.start, query: query.query });
			return;
		}
		if (event.shiftKey) return;
		if (active !== undefined && query !== null) {
			const count = open.length;
			switch (event.key) {
				case "ArrowDown":
					event.preventDefault();
					setHighlight((activeIndex + 1) % count);
					return;
				case "ArrowUp":
					event.preventDefault();
					setHighlight((activeIndex - 1 + count) % count);
					return;
				case "Enter":
				case "Tab":
					event.preventDefault();
					choose(active);
					return;
				default:
					break;
			}
		}
		if (event.key === "Enter") {
			event.preventDefault();
			// A missing receipt can still arrive. Require an explicit new send after edits.
			if (uncertain && !unchanged) {
				submitButton.current?.focus();
				return;
			}
			void send();
		}
	};

	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		void send();
	};

	const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
		const files = filesOf(event.clipboardData);
		if (files.length === 0) return;
		addFiles(files);
		if (event.clipboardData.getData("text/plain") === "")
			event.preventDefault();
	};

	const draggingFiles = (event: DragEvent) =>
		event.dataTransfer.types.includes("Files");

	const status = draftStatus({
		error,
		uncertain,
		unchanged,
		problem: block ?? attachmentErrorText(attachmentProblem),
		rejected:
			rejected && rejection
				? { name: rejected.name, status: rejection.status }
				: undefined,
	});

	return (
		<div className="composer-frame">
			<form
				className="column composer"
				onSubmit={submit}
				onDragEnter={(event) => {
					if (!draggingFiles(event)) return;
					event.preventDefault();
					if (sending) return;
					dragDepth.current += 1;
					setDragging(true);
				}}
				onDragOver={(event) => {
					if (sending) event.dataTransfer.dropEffect = "none";
					if (!draggingFiles(event)) return;
					event.preventDefault();
				}}
				onDragLeave={() => {
					dragDepth.current -= 1;
					if (dragDepth.current <= 0) {
						dragDepth.current = 0;
						setDragging(false);
					}
				}}
				onDrop={(event) => {
					if (!draggingFiles(event)) return;
					event.preventDefault();
					dragDepth.current = 0;
					setDragging(false);
					addFiles(filesOf(event.dataTransfer));
				}}
			>
				<MentionMenu
					menuId={menuId}
					open={open}
					closed={closed}
					activeIndex={activeIndex}
					blocked={blocked}
					choose={choose}
				/>
				<MentionSettings
					adjustable={adjustable}
					changedThinking={changedThinking}
					overrides={overrides}
					setOverrides={setOverrides}
					sending={sending}
				/>
				<div className="composer-box" data-drop={dragging ? "true" : undefined}>
					<AttachTray
						draft={draft}
						sending={sending}
						onRetry={retry}
						onRemove={removeDraft}
						onFocusEmpty={() => field.current?.focus()}
					/>
					<div className="composer-row">
						<textarea
							ref={field}
							className="composer-input"
							rows={1}
							value={text}
							placeholder={placeholderFor(members, blocked)}
							aria-label={t("消息", "Message")}
							aria-autocomplete="list"
							aria-controls={open.length === 0 ? undefined : menuId}
							aria-activedescendant={activeId}
							aria-describedby={`${menuId}-status`}
							readOnly={sending}
							onChange={(event) => {
								const { value, selectionStart } = event.target;
								setText(value);
								setCaret(selectionStart);
								setHighlight(0);
								if (
									!stillDismissed(
										mentionQueryAt(value, selectionStart),
										dismissed,
									)
								) {
									setDismissed(null);
								}
							}}
							onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
							onFocus={() => setFocused(true)}
							onBlur={() => setFocused(false)}
							onKeyDown={onKeyDown}
							onPaste={onPaste}
						/>
						<input
							ref={picker}
							className="sr-only"
							type="file"
							tabIndex={-1}
							aria-hidden="true"
							disabled={sending}
							accept={attachmentAcceptAttribute}
							multiple
							onChange={(event) => {
								addFiles([...(event.target.files ?? [])]);
								event.target.value = "";
							}}
						/>
						<button
							type="button"
							className="icon-button attach"
							aria-label={t(
								"添加文件（图片、PDF、音频、视频、文本），也可以粘贴或拖入",
								"Attach files (images, PDFs, audio, video or text). You can also paste or drop them here.",
							)}
							title={t(
								"添加文件，也可以粘贴或拖入",
								"Attach, paste or drop files",
							)}
							disabled={sending}
							onClick={() => picker.current?.click()}
						>
							<ImageIcon />
						</button>
						<button
							type="submit"
							ref={submitButton}
							className={uncertain || slow ? "send send-text" : "send"}
							aria-label={sendLabel}
							title={`${sendLabel} (Enter)`}
							aria-busy={sending}
							disabled={!canSend}
						>
							{sending && slow ? (
								<>
									<Spinner />
									{sendLabel}
								</>
							) : uncertain ? (
								sendLabel
							) : (
								<SendIcon />
							)}
						</button>
					</div>
					<div
						className={dragging ? "drop-veil is-on" : "drop-veil"}
						aria-hidden="true"
					>
						<ImageIcon />
						<span>{t("放到这条消息里", "Drop files into this message")}</span>
					</div>
				</div>
				{slow && (
					<span role="status" className="sr-only">
						{t(
							"正在发送，完成后可添加附件",
							"Sending. Attach more files when complete.",
						)}
					</span>
				)}
				{status !== null ? (
					<p id={`${menuId}-status`} className="composer-error">
						<span role="alert">{status}</span>
						<CopyDiagnosticsAction
							clientError={error}
							uiMessageShown={status}
						/>
					</p>
				) : (
					<span className="sr-only" id={`${menuId}-status`}>
						{t(
							"Enter 发送，Shift+Enter 换行，@ 提及成员",
							"Enter to send, Shift+Enter for a new line, @ to mention a member",
						)}
					</span>
				)}
			</form>
		</div>
	);
}
