import type { AttachmentDescriptor } from "@pupa/contract/delivery-plan.ts";
import type { Member } from "@pupa/contract/events.ts";
import type { DeliveryId, MemberId, UserId } from "@pupa/contract/ids.ts";
import {
	attachmentAcceptAttribute,
	type MessageImage,
} from "@pupa/contract/images.ts";
import type { Thinking } from "@pupa/contract/thinking.ts";
import {
	type ClipboardEvent,
	type DragEvent,
	type FormEvent,
	type KeyboardEvent,
	useEffect,
	useEffectEvent,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";

import type { BlockedAgents } from "../../agent-readiness.ts";
import { CopyDiagnosticsAction } from "../../diagnostics/index.ts";
import { t } from "../../i18n.ts";
import { ImageIcon, SendIcon, Spinner } from "../../icons.tsx";
import { AttachTray } from "../attachments/index.ts";
import {
	agentMentions,
	MentionMenu,
	MentionSettings,
} from "./ComposerMentions.tsx";
import {
	attachmentErrorText,
	composerDraftKey,
	draftCanSend,
	draftStatus,
	draftStorage,
	placeholderFor,
	readComposerDraft,
	readDraftDetails,
	writeComposerDraft,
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
import { useAttachmentDrafts } from "./use-attachment-drafts.ts";
import { isPostUnderWay, usePostSend } from "./use-post-send.ts";

const safariCompositionKeyCode = 229;

const isComposing = (event: KeyboardEvent) =>
	event.nativeEvent.isComposing || event.keyCode === safariCompositionKeyCode;

const filesOf = (data: DataTransfer | null) =>
	[...(data?.files ?? [])].filter((file) => file.size >= 0);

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
	const lock = useRef(saved.pending !== undefined || isPostUnderWay(draftKey));
	const attachments = useAttachmentDrafts(deliveryId, saved.files, lock);
	const { draft } = attachments;
	const [dragging, setDragging] = useState(false);
	const [overrides, setOverrides] = useState<ReadonlyMap<MemberId, Thinking>>(
		() =>
			new Map(
				saved.overrides.map(({ memberId, thinking }) => [memberId, thinking]),
			),
	);

	const { adjustable, changedThinking } = agentMentions(
		text,
		members,
		overrides,
	);
	const ready = draft.filter((item) => item.status === "ready");
	const uploading = draft.some((item) => item.status === "uploading");
	const failed = draft.some(
		(item) => item.status === "failed" || item.status === "interrupted",
	);
	const post = usePostSend({
		userId,
		deliveryId,
		selfId,
		saved,
		lock,
		text,
		thinking: changedThinking,
		overrides,
		attachments,
		onSent: () => {
			setOverrides(new Map());
			setText("");
			setCaret(0);
			setDismissed(null);
		},
	});
	const { unchanged } = post;
	const sending = post.state.kind === "sending";
	const uncertain = post.state.kind === "uncertain";
	const error = "error" in post.state ? post.state.error : null;
	const rejection =
		post.state.kind === "rejected" ? post.state.rejection : undefined;
	const [slow, setSlow] = useState(false);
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

	useEffect(() => field.current?.focus(), []);

	useLayoutEffect(() => {
		writeComposerDraft(draftStorage, userId, deliveryId, text);
	}, [userId, deliveryId, text]);

	useLayoutEffect(() => {
		onSendingChange?.(sending);
		if (!sending) {
			setSlow(false);
			return;
		}
		const timer = window.setTimeout(() => setSlow(true), 200);
		return () => window.clearTimeout(timer);
	}, [sending, onSendingChange]);

	const cite = useEffectEvent((image: MessageImage) => {
		if (attachments.cite(image)) field.current?.focus();
	});
	useEffect(() => {
		if (citedAttachment != null) cite(citedAttachment.image);
	}, [citedAttachment]);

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

	const choose = (member: Member) => {
		if (query === null) return;
		const next = insertMention(text, query, member.handle);
		pendingCaret.current = next.caret;
		setText(next.text);
		setCaret(next.caret);
		setHighlight(0);
	};

	const sendLabel = sending
		? t("发送中", "Sending")
		: uncertain
			? unchanged
				? t("原样重试", "Retry unchanged")
				: t("发送新消息", "Send as new")
			: t("发送", "Send");

	function send() {
		if (canSend) void post.send();
	}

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
			send();
		}
	};

	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		send();
	};

	const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
		const files = filesOf(event.clipboardData);
		if (files.length === 0) return;
		attachments.add(files);
		if (event.clipboardData.getData("text/plain") === "")
			event.preventDefault();
	};

	const draggingFiles = (event: DragEvent) =>
		event.dataTransfer.types.includes("Files");

	const status = draftStatus({
		error,
		uncertain,
		unchanged,
		problem: block ?? attachmentErrorText(attachments.problem),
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
					attachments.add(filesOf(event.dataTransfer));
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
						onRetry={attachments.retry}
						onRemove={post.remove}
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
								attachments.add([...(event.target.files ?? [])]);
								event.target.value = "";
							}}
						/>
						<button
							type="button"
							className="icon-button attach"
							aria-label={t(
								"添加、粘贴或拖入文件",
								"Attach, paste or drop files",
							)}
							title={t("添加、粘贴或拖入文件", "Attach, paste or drop files")}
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
						<span>{t("放入此消息", "Drop files here")}</span>
					</div>
				</div>
				{slow && (
					<span role="status" className="sr-only">
						{t(
							"发送中，完成后可添加附件",
							"Sending. Attach more when complete.",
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
							"Enter to send, Shift+Enter for a new line, @ to mention",
						)}
					</span>
				)}
			</form>
		</div>
	);
}
