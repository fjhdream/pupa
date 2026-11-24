import {
	type FormEvent,
	type KeyboardEvent,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import type { Member } from "../shared/events.ts";
import type { DeliveryId, MemberId } from "../shared/ids.ts";
import { Avatar } from "./Avatar.tsx";
import { api, type ClientError, errorText } from "./api.ts";
import { SendIcon } from "./icons.tsx";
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

const placeholderFor = (members: readonly Member[]) => {
	const agent = members.find((member) => member.kind === "agent");
	return agent === undefined
		? "写点什么…… 添加 Agent 后，输入 @ 就能把工作交给它"
		: `输入 @${agent.handle} 把工作交给 ${agent.displayName}，Enter 发送`;
};

export const Composer = ({
	deliveryId,
	selfId,
	members,
	onSent,
}: {
	deliveryId: DeliveryId;
	selfId: MemberId | undefined;
	members: readonly Member[];
	onSent: () => void;
}) => {
	const menuId = useId();
	const field = useRef<HTMLTextAreaElement>(null);
	const pendingCaret = useRef<number | null>(null);
	const [text, setText] = useState("");
	const [caret, setCaret] = useState(0);
	const [focused, setFocused] = useState(false);
	const [dismissed, setDismissed] = useState<Dismissal | null>(null);
	const [highlight, setHighlight] = useState(0);
	const [sending, setSending] = useState(false);
	const [error, setError] = useState<ClientError | null>(null);

	const query = mentionQueryAt(text, caret);
	const suggestions =
		!focused || query === null || stillDismissed(query, dismissed)
			? []
			: suggestMembers(members, query.query, selfId);
	const activeIndex = Math.min(highlight, suggestions.length - 1);
	const active = suggestions[activeIndex];

	useEffect(() => {
		field.current?.focus();
	}, []);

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

	const send = async () => {
		const body = text.trim();
		if (body === "" || sending) return;
		setSending(true);
		setError(null);
		const result = await api.postMessage(deliveryId, { body });
		setSending(false);
		if (!result.ok) {
			setError(result.error);
			return;
		}
		setText("");
		setCaret(0);
		setDismissed(null);
		onSent();
	};

	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (isComposing(event)) return;
		if (active !== undefined && query !== null) {
			const count = suggestions.length;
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

	return (
		<div className="composer-frame">
			<form className="column composer" onSubmit={submit}>
				{active !== undefined && (
					<div
						id={menuId}
						className="mention-menu"
						role="listbox"
						aria-label="提及成员"
					>
						{suggestions.map((member, index) => (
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
								<span className="mention-option-handle">@{member.handle}</span>
								{member.kind === "agent" && (
									<span className="badge">Agent</span>
								)}
							</div>
						))}
					</div>
				)}
				<div className="composer-box">
					<textarea
						ref={field}
						className="composer-input"
						rows={1}
						value={text}
						placeholder={placeholderFor(members)}
						aria-label="消息"
						aria-autocomplete="list"
						aria-controls={active === undefined ? undefined : menuId}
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
					/>
					<button
						type="submit"
						className="send"
						aria-label="发送"
						disabled={text.trim() === "" || sending}
					>
						<SendIcon />
					</button>
				</div>
				<p
					id={`${menuId}-status`}
					className={error === null ? "composer-hint" : "composer-error"}
					role={error === null ? undefined : "alert"}
				>
					{error === null
						? "Enter 发送 · Shift+Enter 换行 · @ 提及成员"
						: `没有发出去：${errorText(error)}`}
				</p>
			</form>
		</div>
	);
};
