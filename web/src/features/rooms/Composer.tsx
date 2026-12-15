import { blankAsEmpty } from "@pupa/contract/blank-text.ts";
import type { AgentMember, Member } from "@pupa/contract/events.ts";
import {
	type ClientMessageId,
	type DeliveryId,
	type ImageId,
	type MemberId,
	newId,
	type UserId,
} from "@pupa/contract/ids.ts";
import {
	cleanImageName,
	ImageMediaType,
	imageLimits,
	imageSentences,
	type MessageImage,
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
import { api, type ClientError, errorText } from "../../api.ts";
import { CopyDiagnosticsAction } from "../../diagnostics/index.ts";
import { ImageIcon, SendIcon, Spinner } from "../../icons.tsx";
import type { BlockedAgents } from "../../readiness.ts";
import { ThinkingControls, ThinkingMark } from "../../ThinkingControls.tsx";
import {
	draftCanSend,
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
			heading={`这一次 · ${member.displayName}`}
		/>
	);
};

const placeholderFor = (members: readonly Member[], blocked: BlockedAgents) => {
	const agent = members.find(
		(member) => member.kind === "agent" && !blocked.has(member.id),
	);
	return agent === undefined
		? "写点什么… 用 @ 交办"
		: `用 @${agent.handle} 交办`;
};

type DraftImage = {
	key: string;
	name: string;
	url: string;
} & (
	| { status: "uploading"; file: File; abort: AbortController }
	| { status: "ready"; image: MessageImage }
	| { status: "failed"; file: File; reason: string | null }
);

const filesOf = (data: DataTransfer | null) =>
	[...(data?.files ?? [])].filter((file) => file.size >= 0);

export const Composer = ({
	userId,
	deliveryId,
	selfId,
	members,
	blocked,
	onSent,
}: {
	userId: UserId;
	deliveryId: DeliveryId;
	selfId: MemberId | undefined;
	members: readonly Member[];
	blocked: BlockedAgents;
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
	const [sending, setSending] = useState(false);
	const sendingRef = useRef(false);
	// The last send that did not succeed. Sending the same message again
	// reuses its ID, so the server stores it once if the first one landed.
	const unsent = useRef<{
		clientMessageId: ClientMessageId;
		body: string;
		images: readonly ImageId[];
		thinking: string;
	} | null>(null);
	const [error, setError] = useState<ClientError | null>(null);
	const [draft, setDraft] = useState<DraftImage[]>([]);
	const [attachmentError, setAttachmentError] = useState<string | null>(null);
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
		!focused || query === null || stillDismissed(query, dismissed)
			? []
			: suggestMembers(members, query.query, selfId);
	const open = suggestions.filter((member) => !blocked.has(member.id));
	const closed = suggestions.filter((member) => blocked.has(member.id));
	const activeIndex = Math.min(highlight, open.length - 1);
	const active = open[activeIndex];
	const ready = draft.filter((item) => item.status === "ready");
	const uploading = draft.some((item) => item.status === "uploading");
	const failed = draft.some((item) => item.status === "failed");
	const block =
		ready.length > 0
			? previewImageMentionBlock(text, members, blocked)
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
				URL.revokeObjectURL(item.url);
			}
			drafts.current = [];
		};
	}, []);

	useEffect(() => {
		writeComposerDraft(sessionStorage, userId, deliveryId, text);
	}, [userId, deliveryId, text]);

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
			URL.revokeObjectURL(item.url);
			if (result.ok) void api.deleteImage(deliveryId, result.value.image.id);
			return;
		}
		if (!result.ok) {
			const sentence =
				(result.error.kind === "api" || result.error.kind === "unrecognized") &&
				result.error.message !== ""
					? result.error.message
					: null;
			replace(
				drafts.current.map((existing) =>
					existing.key === item.key
						? {
								key: item.key,
								name: item.name,
								url: item.url,
								status: "failed",
								reason: sentence,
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
		let problem: string | undefined;
		const starting: Extract<DraftImage, { status: "uploading" }>[] = [];
		for (const file of files) {
			const name = cleanImageName(file.name);
			if (taken >= imageLimits.maxCount) {
				problem ??= imageSentences.count;
				continue;
			}
			if (!ImageMediaType.safeParse(file.type).success) {
				problem ??= imageSentences.type(name);
				continue;
			}
			if (file.size > imageLimits.maxBytes) {
				problem ??= imageSentences.size(name);
				continue;
			}
			taken += 1;
			starting.push({
				key: crypto.randomUUID(),
				name,
				url: URL.createObjectURL(file),
				status: "uploading",
				file,
				abort: new AbortController(),
			});
		}
		setAttachmentError(problem ?? null);
		if (starting.length === 0) return;
		replace([...drafts.current, ...starting]);
		for (const item of starting) void upload(item);
	};

	const removeDraft = (item: DraftImage) => {
		if (sendingRef.current) return;
		replace(drafts.current.filter((existing) => existing.key !== item.key));
		URL.revokeObjectURL(item.url);
		if (item.status === "uploading") item.abort.abort();
		if (item.status === "ready")
			void api.deleteImage(deliveryId, item.image.id);
	};

	const retry = (item: Extract<DraftImage, { status: "failed" }>) => {
		if (sendingRef.current) return;
		const next: Extract<DraftImage, { status: "uploading" }> = {
			key: item.key,
			name: item.name,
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

	const send = async () => {
		const body = blankAsEmpty(text);
		if (!canSend || sendingRef.current) return;
		const sent = ready;
		sendingRef.current = true;
		setSending(true);
		setError(null);
		const images = sent.map((item) => item.image.id);
		const last = unsent.current;
		const thinking = JSON.stringify(changedThinking);
		const clientMessageId =
			last !== null && sameRetry(last, { body, images, thinking })
				? last.clientMessageId
				: newId.clientMessage();
		unsent.current = { clientMessageId, body, images, thinking };
		let result: Awaited<ReturnType<typeof api.postMessage>>;
		try {
			result = await api.postMessage(deliveryId, {
				body,
				...(images.length > 0 ? { images } : {}),
				...(changedThinking.length > 0 ? { thinking: changedThinking } : {}),
				clientMessageId,
			});
		} finally {
			sendingRef.current = false;
			setSending(false);
		}
		if (!result.ok) {
			setError(result.error);
			return;
		}
		setOverrides(new Map());
		unsent.current = null;
		const sentKeys = new Set(sent.map((item) => item.key));
		for (const item of drafts.current) {
			if (sentKeys.has(item.key)) URL.revokeObjectURL(item.url);
		}
		const kept = unsentDrafts(drafts.current, sentKeys);
		replace(kept);
		setText("");
		setCaret(0);
		setDismissed(null);
		if (kept.length === 0) setAttachmentError(null);
		onSent();
	};

	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (isComposing(event)) return;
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
				case "Escape":
					event.preventDefault();
					setDismissed({ start: query.start, query: query.query });
					return;
			}
		}
		if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
			void send();
		}
	};

	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		void send();
	};

	const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
		const files = filesOf(event.clipboardData);
		const images = files.filter((file) => file.type.startsWith("image/"));
		if (images.length === 0) return;
		addFiles(images);
		if (event.clipboardData.getData("text/plain") === "")
			event.preventDefault();
	};

	const draggingFiles = (event: DragEvent) =>
		event.dataTransfer.types.includes("Files");

	const status =
		error !== null
			? `没有发出去：${errorText(error)}`
			: (block ?? attachmentError);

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
							<div id={menuId} role="listbox" aria-label="提及成员">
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
										<span className="mention-option-name">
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
							<ul className="mention-blocked" aria-label="还不能提及">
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
				{adjustable.length > 0 && (
					<div className="mention-once">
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
				)}
				<div className="composer-box" data-drop={dragging ? "true" : undefined}>
					{draft.length > 0 && (
						<div className="attach-tray">
							{draft.map((item) => (
								<div className="thumb-wrap" key={item.key}>
									<figure className="thumb" data-status={item.status}>
										<img src={item.url} alt={item.name} />
									</figure>
									<div className="thumb-status">
										<span className="thumb-name" title={item.name}>
											{item.name}
										</span>
										{item.status === "uploading" && (
											<span className="st" data-tone="busy">
												<ImageIcon />
												上传中
											</span>
										)}
										{item.status === "failed" && (
											<span
												className="st"
												data-tone="bad"
												role="alert"
												aria-label={`${item.name} 上传失败`}
											>
												上传失败
												{item.reason && `，${item.reason}`}
											</span>
										)}
									</div>
									{item.status === "failed" && (
										<button
											type="button"
											className="thumb-action thumb-retry"
											aria-label={`重试上传「${item.name}」`}
											disabled={sending}
											onClick={(event) => {
												event.currentTarget.parentElement
													?.querySelector<HTMLButtonElement>(".thumb-remove")
													?.focus();
												retry(item);
											}}
										>
											重试
										</button>
									)}
									<button
										type="button"
										className="thumb-action thumb-remove"
										aria-label={`移除图片「${item.name}」`}
										disabled={sending}
										onClick={(event) => {
											const row = event.currentTarget.parentElement;
											const neighbor =
												row?.nextElementSibling ?? row?.previousElementSibling;
											const next =
												neighbor?.querySelector<HTMLButtonElement>("button");
											if (next) next.focus();
											else if (event.detail === 0) field.current?.focus();
											removeDraft(item);
										}}
									>
										移除
									</button>
								</div>
							))}
						</div>
					)}
					<div className="composer-row">
						<textarea
							ref={field}
							className="composer-input"
							rows={1}
							value={text}
							placeholder={placeholderFor(members, blocked)}
							aria-label="消息"
							aria-autocomplete="list"
							aria-controls={open.length === 0 ? undefined : menuId}
							aria-activedescendant={
								active === undefined ? undefined : `${menuId}-${active.id}`
							}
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
							accept="image/jpeg,image/png,image/gif,image/webp"
							multiple
							onChange={(event) => {
								addFiles([...(event.target.files ?? [])]);
								event.target.value = "";
							}}
						/>
						<button
							type="button"
							className="icon-button attach"
							aria-label="添加图片，也可以粘贴或拖入"
							title="添加图片，也可以粘贴或拖入"
							disabled={sending}
							onClick={() => picker.current?.click()}
						>
							<ImageIcon />
						</button>
						<button
							type="submit"
							className="send"
							aria-label="发送"
							title="发送"
							aria-busy={sending}
							disabled={!canSend}
						>
							{sending ? <Spinner /> : <SendIcon />}
						</button>
					</div>
					<div
						className={dragging ? "drop-veil is-on" : "drop-veil"}
						aria-hidden="true"
					>
						<ImageIcon />
						<span>放到这条消息里</span>
					</div>
				</div>
				<p
					id={`${menuId}-status`}
					className={status !== null ? "composer-error" : "composer-hint"}
				>
					{status !== null ? (
						<>
							<span role="alert">{status}</span>
							<CopyDiagnosticsAction
								clientError={error}
								uiMessageShown={status}
							/>
						</>
					) : (
						<>
							<span className="sr-only">
								Enter 发送，Shift+Enter 换行，@ 提及成员
							</span>
							<span className="composer-hint-row" aria-hidden="true">
								<span className="hint-chip">
									<kbd>↵</kbd> 发送
								</span>
								<span className="hint-chip">
									<kbd>⇧↵</kbd> 换行
								</span>
								<span className="hint-chip">
									<kbd>@</kbd> 提及
								</span>
							</span>
						</>
					)}
				</p>
			</form>
		</div>
	);
};
