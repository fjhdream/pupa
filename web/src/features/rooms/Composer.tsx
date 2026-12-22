import { blankAsEmpty } from "@pupa/contract/blank-text.ts";
import type { AttachmentDescriptor } from "@pupa/contract/delivery-plan.ts";
import type { AgentMember, Member } from "@pupa/contract/events.ts";
import {
	type ClientMessageId,
	type DeliveryId,
	type ImageId,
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
import { parseMentions } from "@pupa/contract/mentions.ts";
import {
	concreteThinking,
	initialThinking,
	offersThinking,
	type Thinking,
} from "@pupa/contract/thinking.ts";
import {
	type ClipboardEvent,
	type DragEvent,
	type FormEvent,
	type KeyboardEvent,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Avatar } from "../../Avatar.tsx";
import type { BlockedAgents } from "../../agent-readiness.ts";
import { api, type ClientError, errorText } from "../../api.ts";
import { CopyDiagnosticsAction } from "../../diagnostics/index.ts";
import { t } from "../../i18n.ts";
import { ImageIcon, SendIcon, Spinner } from "../../icons.tsx";
import { ThinkingControls, ThinkingMark } from "../../ThinkingControls.tsx";
import { AttachTray, type DraftImage } from "../attachments/index.ts";
import {
	type AttachmentError,
	attachmentErrorText,
	composerDraftKey,
	draftCanSend,
	placeholderFor,
	readComposerDraft,
	sameRetry,
	unsentDrafts,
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

const safariCompositionKeyCode = 229;

const isComposing = (event: KeyboardEvent) =>
	event.nativeEvent.isComposing || event.keyCode === safariCompositionKeyCode;

const isAgent = (member: Member): member is AgentMember =>
	member.kind === "agent";

const OnceControl = ({
	member,
	thinking,
	onChange,
}: {
	member: AgentMember;
	thinking: Thinking;
	onChange: (thinking: Thinking) => void;
}) => {
	const [open, setOpen] = useState<string | null>(null);
	return (
		<ThinkingControls
			model={member.agent.model}
			thinking={thinking}
			notice={null}
			open={open}
			onOpen={setOpen}
			onChange={onChange}
			heading={t(
				`这一次 · ${member.displayName}`,
				`This run · ${member.displayName}`,
			)}
		/>
	);
};

const revokeUrl = (url: string | null) => {
	if (url?.startsWith("blob:")) URL.revokeObjectURL(url);
};

const filesOf = (data: DataTransfer | null) =>
	[...(data?.files ?? [])].filter((file) => file.size >= 0);

// A post and its retry ID must outlive navigating away from the room.
const unconfirmed = new Map<
	string,
	{
		clientMessageId: ClientMessageId;
		body: string;
		images: readonly ImageId[];
		reusedImages: readonly ImageId[];
		thinking: string;
		files: Array<Extract<DraftImage, { status: "ready" }>>;
		overrides: ReadonlyMap<MemberId, Thinking>;
		reply: ReturnType<typeof api.postMessage>;
	}
>();

export const Composer = ({
	userId,
	deliveryId,
	selfId,
	members,
	blocked,
	citedAttachment,
	onSent,
}: {
	userId: UserId;
	deliveryId: DeliveryId;
	selfId: MemberId | undefined;
	members: readonly Member[];
	blocked: BlockedAgents;
	citedAttachment?: { seq: number; image: MessageImage } | null;
	onSent: () => void;
}) => {
	const menuId = useId();
	const field = useRef<HTMLTextAreaElement>(null);
	const picker = useRef<HTMLInputElement>(null);
	const pendingCaret = useRef<number | null>(null);
	const drafts = useRef<DraftImage[]>([]);
	const dragDepth = useRef(0);
	const [text, setText] = useState(() =>
		readComposerDraft(sessionStorage, userId, deliveryId),
	);
	const [caret, setCaret] = useState(0);
	const [focused, setFocused] = useState(false);
	const [dismissed, setDismissed] = useState<Dismissal | null>(null);
	const [highlight, setHighlight] = useState(0);
	const draftKey = composerDraftKey(userId, deliveryId);
	const [restored] = useState(() => {
		const post = unconfirmed.get(draftKey);
		return post?.body === blankAsEmpty(text) ? post : undefined;
	});
	const [sending, setSending] = useState(restored !== undefined);
	const sendingRef = useRef(sending);
	const [error, setError] = useState<ClientError | null>(null);
	const [draft, setDraft] = useState<DraftImage[]>([]);
	const [attachmentProblem, setAttachmentProblem] =
		useState<AttachmentError | null>(null);
	const attachmentError = attachmentErrorText(attachmentProblem);
	const [dragging, setDragging] = useState(false);
	const [overrides, setOverrides] = useState<ReadonlyMap<MemberId, Thinking>>(
		() => new Map(),
	);

	const replace = (next: DraftImage[]) => {
		drafts.current = next;
		setDraft(next);
	};

	const mentioned = parseMentions(text, members).flatMap((id) => {
		const member = members.find((candidate) => candidate.id === id);
		return member !== undefined && isAgent(member) ? [member] : [];
	});
	const adjustable = mentioned.filter((member) =>
		offersThinking(member.agent.runner),
	);
	const thinkingFor = (member: AgentMember): Thinking =>
		overrides.get(member.id) ??
		member.agent.thinking ??
		initialThinking(member.agent.runner, member.agent.model);
	const changedThinking = mentioned.flatMap((member) => {
		if (!offersThinking(member.agent.runner)) return [];
		const override = overrides.get(member.id);
		if (override === undefined) return [];
		const saved = concreteThinking(
			member.agent.runner,
			member.agent.model,
			member.agent.thinking,
		);
		const next = concreteThinking(
			member.agent.runner,
			member.agent.model,
			override,
		);
		if (
			saved === undefined ||
			next === undefined ||
			JSON.stringify(saved) === JSON.stringify(next)
		) {
			return [];
		}
		return [{ agentId: member.id, thinking: next }];
	});

	const query = mentionQueryAt(text, caret);
	const suggestions =
		sending || !focused || query === null || stillDismissed(query, dismissed)
			? []
			: suggestMembers(members, query.query, selfId);
	const open = suggestions.filter((member) => !blocked.has(member.id));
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
	const failed = draft.some((item) => item.status === "failed");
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
	const canSend = draftCanSend({
		text,
		ready: ready.length,
		uploading,
		failed,
		sending,
		blocked: block !== null,
	});

	useEffect(() => {
		field.current?.focus();
		return () => {
			for (const item of drafts.current) {
				if (item.status === "uploading") item.abort.abort();
				revokeUrl(item.url);
			}
			drafts.current = [];
		};
	}, []);

	useEffect(() => {
		writeComposerDraft(sessionStorage, userId, deliveryId, text);
	}, [userId, deliveryId, text]);

	useEffect(() => {
		if (!restored) return;
		void restored.reply.then((result) => {
			if (!field.current) return;
			sendingRef.current = false;
			setSending(false);
			if (result.ok) {
				setText("");
			} else {
				drafts.current = restored.files;
				setDraft(restored.files);
				setOverrides(restored.overrides);
				setError(result.error);
			}
		});
	}, [restored]);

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
		if (!drafts.current.some((existing) => existing.key === item.key)) {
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
		if (
			unconfirmed.get(draftKey)?.files.some((file) => file.key === item.key)
		) {
			unconfirmed.delete(draftKey);
		}
		replace(drafts.current.filter((existing) => existing.key !== item.key));
		revokeUrl(item.url);
		if (item.status === "uploading") item.abort.abort();
		if (item.status === "ready" && item.reused !== true)
			void api.deleteImage(deliveryId, item.image.id);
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
		thinking: JSON.stringify(changedThinking),
	};
	const last = unconfirmed.get(draftKey);
	const retryId = last && sameRetry(last, post) ? last.clientMessageId : null;
	const uncertain = error !== null && error.kind !== "api";
	const unchanged = retryId !== null && !uploading && !failed;
	const sendLabel = uncertain
		? unchanged
			? t("原样重试", "Retry unchanged")
			: t("发送新消息", "Send as new")
		: t("发送", "Send");

	const send = async () => {
		if (!canSend || sendingRef.current) return;
		const sent = ready;
		sendingRef.current = true;
		setSending(true);
		setError(null);
		const { body, images, reusedImages } = post;
		const clientMessageId = retryId ?? newClientMessageId();
		const reply = api.postMessage(deliveryId, {
			body,
			...(images.length > 0 ? { images } : {}),
			...(reusedImages.length > 0 ? { reusedImages } : {}),
			...(changedThinking.length > 0 ? { thinking: changedThinking } : {}),
			clientMessageId,
		});
		unconfirmed.set(draftKey, {
			...post,
			clientMessageId,
			reply,
			overrides,
			// Local preview URLs are revoked when leaving the delivery.
			files: sent.map((item) =>
				item.url?.startsWith("blob:") ? { ...item, url: null } : item,
			),
		});
		let result: Awaited<ReturnType<typeof api.postMessage>>;
		try {
			result = await reply;
		} finally {
			sendingRef.current = false;
			setSending(false);
		}
		if (!result.ok) {
			setError(result.error);
			return;
		}
		if (unconfirmed.get(draftKey)?.reply !== reply) return;
		unconfirmed.delete(draftKey);
		if (readComposerDraft(sessionStorage, userId, deliveryId) === text) {
			writeComposerDraft(sessionStorage, userId, deliveryId, "");
		}
		setOverrides(new Map());
		const sentKeys = new Set(sent.map((item) => item.key));
		for (const item of drafts.current) {
			if (sentKeys.has(item.key)) revokeUrl(item.url);
		}
		const kept = unsentDrafts(drafts.current, sentKeys);
		replace(kept);
		setText("");
		setCaret(0);
		setDismissed(null);
		if (kept.length === 0) setAttachmentProblem(null);
		onSent();
	};

	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (isComposing(event)) return;
		if (event.key === "Escape" && query && suggestions.length > 0) {
			event.preventDefault();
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
			void send();
		}
	};

	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		void send();
	};

	const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
		const files = filesOf(event.clipboardData).filter(
			(file) =>
				normalizeAttachmentMediaType(file.type, file.name) !== undefined,
		);
		if (files.length === 0) return;
		addFiles(files);
		if (event.clipboardData.getData("text/plain") === "")
			event.preventDefault();
	};

	const draggingFiles = (event: DragEvent) =>
		event.dataTransfer.types.includes("Files");

	const status =
		error === null
			? (block ?? attachmentError)
			: uncertain && !unchanged
				? (block ??
					attachmentError ??
					t(
						"上次发送结果未确认，修改后将作为新消息发送。",
						"Your last send is unconfirmed. Edits will be sent as a new message.",
					))
				: error.kind === "network"
					? t(
							"连接中断，发送结果未确认。恢复连接后可原样重试。",
							"Connection lost. The send is unconfirmed. Reconnect to retry unchanged.",
						)
					: error.kind === "api"
						? t(
								`没有发出去：${errorText(error)}`,
								`Not sent. ${errorText(error)}`,
							)
						: t(
								`发送结果未确认：${errorText(error)}`,
								`Send unconfirmed. ${errorText(error)}`,
							);

	const settings = (
		<div className="mention-once" inert={sending}>
			{adjustable.map((member) => (
				<OnceControl
					key={member.id}
					member={member}
					thinking={thinkingFor(member)}
					onChange={(next) =>
						setOverrides((current) => {
							const copy = new Map(current);
							copy.set(member.id, next);
							return copy;
						})
					}
				/>
			))}
		</div>
	);

	return (
		<div className="composer-frame">
			<form
				className="column composer"
				onSubmit={submit}
				onDragEnter={(event) => {
					if (!draggingFiles(event)) return;
					event.preventDefault();
					dragDepth.current += 1;
					setDragging(true);
				}}
				onDragOver={(event) => {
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
				{(open.length > 0 || closed.length > 0) && (
					<div className="mention-menu">
						{open.length > 0 && (
							<div
								id={menuId}
								role="listbox"
								aria-label={t("提及成员", "Mention a member")}
							>
								{open.map((member, index) => (
									<div
										key={member.id}
										id={`${menuId}-${member.id}`}
										className="mention-option"
										role="option"
										aria-selected={index === activeIndex}
										tabIndex={-1}
										onMouseDown={(event) => {
											event.preventDefault();
											choose(member);
										}}
										onMouseMove={() => setHighlight(index)}
									>
										<Avatar member={member} size="sm" />
										<span
											className="mention-option-name"
											title={member.displayName}
										>
											{member.displayName}
										</span>
										<span className="mention-option-handle">
											@{member.handle}
										</span>
										{member.kind === "agent" && (
											<>
												<span className="badge">Agent</span>
												<ThinkingMark
													runner={member.agent.runner}
													model={member.agent.model}
													thinking={member.agent.thinking}
												/>
											</>
										)}
									</div>
								))}
							</div>
						)}
						{closed.length > 0 && (
							<ul
								className="mention-blocked"
								aria-label={t("还不能提及", "Unavailable members")}
							>
								{closed.map((member) => (
									<li key={member.id} className="mention-blocked-item">
										<span className="mention-blocked-handle">
											@{member.handle}
										</span>
										<span>{blocked.get(member.id)?.hint}</span>
									</li>
								))}
							</ul>
						)}
					</div>
				)}
				{adjustable.length > 1 ? (
					<details className="mention-settings">
						<summary>
							{t(
								`本次设置 · ${adjustable.length} 位 Agent`,
								`This run · ${adjustable.length} agents`,
							)}
							{changedThinking.length > 0 &&
								t(
									` · 已改 ${changedThinking.length} 位`,
									` · ${changedThinking.length} changed`,
								)}
						</summary>
						{settings}
					</details>
				) : (
					adjustable.length === 1 && settings
				)}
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
							className={uncertain ? "send send-text" : "send"}
							aria-label={sendLabel}
							title={`${sendLabel} (Enter)`}
							aria-busy={sending}
							disabled={!canSend}
						>
							{sending ? <Spinner /> : uncertain ? sendLabel : <SendIcon />}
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
};
