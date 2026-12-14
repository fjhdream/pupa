import type {
	ContextPatch,
	ListField,
	SharedContext,
} from "@pupa/contract/context.ts";
import type { DeliveryId } from "@pupa/contract/ids.ts";
import { PatchContextRequest } from "@pupa/contract/web-api.ts";
import {
	type FormEvent,
	type ReactNode,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { api, errorText } from "../../api.ts";
import {
	BanIcon,
	ChatIcon,
	ChevronIcon,
	DocumentIcon,
	FlagIcon,
	HelpIcon,
	LockIcon,
	PencilIcon,
	TargetIcon,
} from "../../icons.tsx";
import { saveListEdit, saveTextEdit } from "./context-edit.ts";
import { agreementSections, type SectionId } from "./context-view.ts";

type Row = { id: string; value: string };

type Editor =
	| { kind: "closed" }
	| { kind: "focus"; value: string; base: string }
	| { kind: "goal"; value: string; base: string }
	| { kind: "list"; field: ListField; items: Row[]; base: readonly string[] };

const listLabels = {
	constraints: "不能做",
	decisions: "已经定了",
	openQuestions: "还没定",
} as const satisfies Record<ListField, string>;

const sectionIcons = {
	goal: <TargetIcon />,
	constraints: <BanIcon />,
	decisions: <LockIcon />,
	openQuestions: <HelpIcon />,
} satisfies Record<SectionId, ReactNode>;

const tooLong = "这条没有写进去。请把每条写在 500 字以内，并且不要超过 40 条。";
const conflicted =
	"约定刚被更新了。请先取消，再按最新内容修改，以免盖掉别人的改动。";

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

const safariCompositionKeyCode = 229;

const isComposingKey = (event: KeyboardEvent) =>
	event.isComposing || event.keyCode === safariCompositionKeyCode;

export const ContextCard = ({
	deliveryId,
	context,
	open,
	setOpen,
}: {
	deliveryId: DeliveryId;
	context: SharedContext;
	open: boolean;
	setOpen: (value: boolean) => void;
}) => {
	const [editor, setEditor] = useState<Editor>({ kind: "closed" });
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const rows = useRef(0);
	const toggleRef = useRef<HTMLButtonElement>(null);
	const focusFieldRef = useRef<HTMLTextAreaElement>(null);
	const editorKind = useRef(editor.kind);
	const savingRef = useRef(saving);
	const panelId = useId();
	editorKind.current = editor.kind;
	savingRef.current = saving;
	const nextRow = (value = ""): Row => {
		rows.current += 1;
		return { id: `row-${rows.current}`, value };
	};

	const preview = oneLine(context.focus);
	const written = preview !== "";
	const sections = agreementSections(context);
	const actionLabel = open ? "收起" : written ? "完整约定" : "写一下";
	const actionTitle = !open && written ? `完整约定 · ${preview}` : actionLabel;
	const closeEditor = () => {
		setEditor({ kind: "closed" });
		setError(null);
	};
	const editorKey = (value: Editor) =>
		value.kind === "list" ? `list:${value.field}` : value.kind;
	const draftOf = (value: Editor) => {
		if (value.kind === "focus" || value.kind === "goal") return value.value;
		if (value.kind === "list") {
			return value.items.map((item) => item.value).join("\n");
		}
		return "";
	};

	const closePanel = () => {
		setOpen(false);
		setEditor({ kind: "closed" });
		setError(null);
		toggleRef.current?.focus();
	};

	const openPanel = () => {
		setError(null);
		if (editor.kind !== "closed") {
			setOpen(true);
			return;
		}
		if (preview === "") {
			setEditor({
				kind: "focus",
				value: context.focus,
				base: context.focus,
			});
		} else {
			setEditor({ kind: "closed" });
		}
		setOpen(true);
	};

	useEffect(() => {
		if (open && editor.kind === "focus") focusFieldRef.current?.focus();
	}, [open, editor.kind]);

	useEffect(() => {
		if (!open) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (isComposingKey(event)) return;
			if (event.key !== "Escape" || event.defaultPrevented) return;
			if (savingRef.current) return;
			if (
				document.querySelector("dialog[open], :popover-open, .member-rail") !==
				null
			) {
				return;
			}
			event.preventDefault();
			if (editorKind.current !== "closed") {
				setEditor({ kind: "closed" });
				setError(null);
				toggleRef.current?.focus();
				return;
			}
			setOpen(false);
			setError(null);
			toggleRef.current?.focus();
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [open, setOpen]);

	const save = async (
		patches: ContextPatch[],
		base: {
			goal?: string;
			focus?: string;
			constraints?: readonly string[];
			decisions?: readonly string[];
			openQuestions?: readonly string[];
		},
	) => {
		if (patches.length === 0) {
			closeEditor();
			return;
		}
		const parsed = PatchContextRequest.safeParse({ patches, base });
		if (!parsed.success) {
			setError(tooLong);
			return;
		}
		const saved = editorKey(editor);
		const submitted = draftOf(editor);
		setSaving(true);
		setError(null);
		const result = await api.patchContext(deliveryId, parsed.data);
		setSaving(false);
		if (!result.ok) {
			setError(errorText(result.error));
			return;
		}
		setEditor((current) =>
			editorKey(current) === saved && draftOf(current) === submitted
				? { kind: "closed" }
				: current,
		);
	};

	const onFocus = (event: FormEvent) => {
		event.preventDefault();
		if (editor.kind !== "focus") return;
		const decision = saveTextEdit(
			"focus",
			editor.base,
			editor.value,
			context.focus,
		);
		if (!decision.ok) {
			setError(conflicted);
			return;
		}
		void save(decision.patches, { focus: editor.base });
	};

	const onGoal = (event: FormEvent) => {
		event.preventDefault();
		if (editor.kind !== "goal") return;
		const decision = saveTextEdit(
			"goal",
			editor.base,
			editor.value,
			context.goal,
		);
		if (!decision.ok) {
			setError(conflicted);
			return;
		}
		void save(decision.patches, { goal: editor.base });
	};

	const onList = (event: FormEvent) => {
		event.preventDefault();
		if (editor.kind !== "list") return;
		const decision = saveListEdit(
			editor.field,
			editor.base,
			editor.items.map((item) => item.value),
			context[editor.field],
		);
		if (!decision.ok) {
			setError(conflicted);
			return;
		}
		void save(decision.patches, { [editor.field]: editor.base });
	};

	return (
		<section
			className="context-card"
			aria-label="共享约定"
			data-expanded={open ? "true" : "false"}
		>
			<div className="context-compact" data-busy={saving ? "true" : "false"}>
				<span className="context-compact-label">共享约定</span>
				<span
					className="context-compact-text sr-only"
					data-empty={written ? "false" : "true"}
					aria-live="polite"
				>
					{written ? preview : "还没写眼前这一步"}
				</span>
				<button
					ref={toggleRef}
					type="button"
					className="context-compact-action"
					aria-expanded={open}
					aria-controls={open ? panelId : undefined}
					aria-label={actionLabel}
					disabled={saving}
					title={actionTitle}
					onClick={() => {
						if (saving) return;
						if (open) closePanel();
						else openPanel();
					}}
				>
					{open ? (
						<ChevronIcon className="icon-up" />
					) : written ? (
						<DocumentIcon />
					) : (
						<PencilIcon />
					)}
				</button>
			</div>
			{open && (
				<div className="context-body" id={panelId}>
					{error !== null && (
						<p className="field-error" role="alert">
							{error}
						</p>
					)}
					<div className="context-focus-block">
						<div className="context-section-head">
							<span className="context-label-row">
								<FlagIcon />
								<h2 className="context-label">眼前这一步</h2>
							</span>
							{editor.kind === "closed" && (
								<EditButton
									label="修改眼前这一步"
									onClick={() =>
										setEditor({
											kind: "focus",
											value: context.focus,
											base: context.focus,
										})
									}
								/>
							)}
						</div>
						{editor.kind === "focus" ? (
							<form className="context-editor" onSubmit={onFocus}>
								<label className="field">
									<span className="sr-only">眼前这一步</span>
									<textarea
										ref={focusFieldRef}
										className="input"
										rows={3}
										value={editor.value}
										aria-label="眼前这一步"
										disabled={saving}
										onChange={(event) => {
											if (saving) return;
											setEditor({ ...editor, value: event.target.value });
										}}
									/>
								</label>
								<EditorActions saving={saving} onCancel={closeEditor} />
							</form>
						) : (
							<p
								className="context-focus"
								data-empty={written ? "false" : "true"}
							>
								{written ? context.focus : "还没写"}
							</p>
						)}
						{!written && (
							<p className="hint-inline">
								<ChatIcon />
								<span>聊天里发「下一步：…」也可以改</span>
							</p>
						)}
					</div>
					{sections.map((section) => (
						<div className="context-section" key={section.id}>
							<div className="context-section-head">
								<span className="context-label-row">
									{sectionIcons[section.id]}
									<h2 className="context-label">{section.label}</h2>
								</span>
								{editor.kind === "closed" && (
									<EditButton
										label={`修改${section.label}`}
										onClick={() =>
											setEditor(
												section.id === "goal"
													? {
															kind: "goal",
															value: context.goal,
															base: context.goal,
														}
													: {
															kind: "list",
															field: section.id,
															base: context[section.id],
															items: (context[section.id].length === 0
																? [""]
																: context[section.id]
															).map((value) => nextRow(value)),
														},
											)
										}
									/>
								)}
							</div>
							{editor.kind === "goal" && section.id === "goal" ? (
								<form className="context-editor" onSubmit={onGoal}>
									<label className="field">
										<span className="sr-only">我们要做</span>
										<textarea
											className="input"
											rows={2}
											value={editor.value}
											aria-label="我们要做"
											disabled={saving}
											onChange={(event) => {
												if (saving) return;
												setEditor({ ...editor, value: event.target.value });
											}}
										/>
									</label>
									<EditorActions saving={saving} onCancel={closeEditor} />
								</form>
							) : editor.kind === "list" && editor.field === section.id ? (
								<form className="context-editor" onSubmit={onList}>
									{editor.items.map((item, index) => (
										<div className="context-row" key={item.id}>
											<input
												className="input"
												value={item.value}
												aria-label={`${listLabels[editor.field]}，第 ${index + 1} 条`}
												disabled={saving}
												onChange={(event) => {
													if (saving) return;
													setEditor({
														...editor,
														items: editor.items.map((current) =>
															current.id === item.id
																? { ...current, value: event.target.value }
																: current,
														),
													});
												}}
											/>
											<button
												type="button"
												className="link-button"
												aria-label={`删除${listLabels[editor.field]}第 ${index + 1} 条`}
												disabled={saving}
												onClick={() => {
													if (saving) return;
													setEditor({
														...editor,
														items:
															editor.items.length === 1
																? [nextRow()]
																: editor.items.filter(
																		(current) => current.id !== item.id,
																	),
													});
												}}
											>
												删除
											</button>
										</div>
									))}
									<button
										type="button"
										className="link-button"
										disabled={saving}
										onClick={() => {
											if (saving) return;
											setEditor({
												...editor,
												items: [...editor.items, nextRow()],
											});
										}}
									>
										再加一条
									</button>
									<EditorActions saving={saving} onCancel={closeEditor} />
								</form>
							) : (
								<p className="context-prose">
									{section.text === "" ? "还没有" : section.text}
								</p>
							)}
						</div>
					))}
					{context.summary !== "" && editor.kind === "closed" && (
						<p className="context-summary">
							整理（仅供阅读）：{context.summary}
						</p>
					)}
				</div>
			)}
		</section>
	);
};

const EditButton = ({
	label,
	onClick,
}: {
	label: string;
	onClick: () => void;
}) => (
	<button
		type="button"
		className="link-button is-icon"
		aria-label={label}
		title={label}
		onClick={onClick}
	>
		<PencilIcon />
	</button>
);

const EditorActions = ({
	saving,
	onCancel,
}: {
	saving: boolean;
	onCancel: () => void;
}) => (
	<div className="context-actions">
		<button
			type="submit"
			className="button button-primary button-small"
			disabled={saving}
		>
			保存
		</button>
		<button
			type="button"
			className="button button-small"
			onClick={onCancel}
			disabled={saving}
		>
			取消
		</button>
	</div>
);
