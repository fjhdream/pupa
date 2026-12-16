import {
	type ContextPatch,
	emptyContext,
	type ListField,
	type SharedContext,
} from "@pupa/contract/context.ts";
import type { DeliveryId } from "@pupa/contract/ids.ts";
import { PatchContextRequest } from "@pupa/contract/web-api.ts";
import {
	type FormEvent,
	type ReactNode,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { api, errorText, isApiError, staleContextMessage } from "../../api.ts";
import { usePanelEscape } from "../../Dialog.tsx";
import {
	AgreementIcon,
	AskIcon,
	BanIcon,
	DecisionIcon,
	DraftIcon,
	FlagIcon,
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
	decisions: <DecisionIcon />,
	openQuestions: <AskIcon />,
} satisfies Record<SectionId, ReactNode>;

const tooLong = "最多 40 条，每条不超过 500 字。";

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

export const ContextCard = ({
	loaded,
	deliveryId,
	context,
	open,
	setOpen,
}: {
	deliveryId: DeliveryId;
	loaded: boolean;
	context: SharedContext;
	open: boolean;
	setOpen: (value: boolean) => void;
}) => {
	const [editor, setEditor] = useState<Editor>({ kind: "closed" });
	const [review, setReview] = useState<"none" | "required" | "comparing">(
		"none",
	);
	const latestRef = useRef<HTMLDivElement>(null);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const rows = useRef(0);
	const toggleRef = useRef<HTMLButtonElement>(null);
	const bodyRef = useRef<HTMLDivElement>(null);
	const lastSection = useRef<string | null>(null);
	const panelId = useId();
	const nextRow = (value = ""): Row => {
		rows.current += 1;
		return { id: `row-${rows.current}`, value };
	};

	const preview = oneLine(context.focus);
	const written = preview !== "";
	// Creation and the opening step can arrive in separate frames. A legacy
	// delivery may have no patch at all. Only auto-edit a known empty step.
	const quickEdit = context !== emptyContext && !written;
	const sections = agreementSections(context);
	const foldedDraft = !open && editor.kind !== "closed";
	const actionLabel = !loaded
		? "正在加载共享约定"
		: open
			? "收起"
			: editor.kind !== "closed"
				? "继续编辑共享约定"
				: quickEdit
					? "写一下"
					: "完整约定";
	const actionTitle =
		!open && written && editor.kind === "closed"
			? `完整约定 · ${preview}`
			: actionLabel;
	const closeEditor = () => {
		setEditor({ kind: "closed" });
		setReview("none");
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
		toggleRef.current?.focus();
	};

	const openPanel = () => {
		if (editor.kind !== "closed") {
			setOpen(true);
			return;
		}
		setError(null);
		if (quickEdit) {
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

	const editing = editor.kind === "list" ? editor.field : editor.kind;
	const decision =
		editor.kind === "closed"
			? null
			: editor.kind === "list"
				? saveListEdit(
						editor.field,
						editor.base,
						editor.items.map((item) => item.value),
						context[editor.field],
					)
				: saveTextEdit(
						editor.kind,
						editor.base,
						editor.value,
						context[editor.kind],
					);
	const stale = decision?.ok === false || review === "required";
	const comparing = !stale && review === "comparing";
	useLayoutEffect(() => {
		if (comparing) latestRef.current?.focus();
	}, [comparing]);

	useLayoutEffect(() => {
		const body = bodyRef.current;
		if (!open || !body) return;
		if (editing !== "closed") {
			lastSection.current = editing;
			body.querySelector<HTMLElement>(".context-editor .input")?.focus();
		} else if (lastSection.current) {
			if (document.activeElement === document.body) {
				body
					.querySelector<HTMLButtonElement>(
						`[data-section="${lastSection.current}"] button`,
					)
					?.focus();
			}
			lastSection.current = null;
		}
	}, [open, editing]);

	usePanelEscape(open && !saving, "agreement", () => {
		if (stale || comparing) return closePanel();
		if (editor.kind === "closed") setOpen(false);
		closeEditor();
		toggleRef.current?.focus();
	});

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
			if (isApiError(result.error, "stale_context")) {
				setReview("required");
			} else {
				setError(errorText(result.error));
			}
			return;
		}
		setReview("none");
		setEditor((current) =>
			editorKey(current) === saved && draftOf(current) === submitted
				? { kind: "closed" }
				: current,
		);
	};

	const onSubmit = (event: FormEvent) => {
		event.preventDefault();
		if (saving || editor.kind === "closed" || decision === null) return;
		if (!decision.ok || review === "required") {
			// Save only against the snapshot the user reviewed. Another edit
			// invalidates it even while this comparison is open.
			setEditor(
				editor.kind === "list"
					? { ...editor, base: context[editor.field] }
					: { ...editor, base: context[editor.kind] },
			);
			setReview("comparing");
			setError(null);
			return;
		}
		void save(decision.patches, { [editing]: editor.base });
	};

	const comparison = stale ? (
		<p className="field-error" role="alert">
			{staleContextMessage}
		</p>
	) : comparing && editor.kind !== "closed" ? (
		<div className="context-latest" tabIndex={-1} ref={latestRef} role="status">
			<span className="context-label">最新内容</span>
			<p>
				{(editor.kind === "list" ? editor.base.join("\n") : editor.base) ||
					"（空）"}
			</p>
			<p className="context-hint">请在下方合并修改，保存会替换以上内容。</p>
		</div>
	) : null;
	const actions = (
		<div className="context-actions">
			<button
				type="submit"
				className="button button-primary button-small"
				disabled={saving}
			>
				{stale ? "对照最新内容" : comparing ? "保存我的修改" : "保存"}
			</button>
			<button
				type="button"
				className="button button-small"
				onClick={closeEditor}
				disabled={saving}
			>
				{stale || comparing ? "放弃我的修改" : "取消"}
			</button>
		</div>
	);

	return (
		<section
			className="context-card"
			aria-label="共享约定"
			data-expanded={open ? "true" : "false"}
		>
			<button
				ref={toggleRef}
				type="button"
				className="context-compact"
				aria-expanded={open}
				aria-controls={open ? panelId : undefined}
				aria-label={actionLabel}
				disabled={!loaded || saving}
				title={actionTitle}
				onClick={() => {
					if (saving) return;
					if (open) closePanel();
					else openPanel();
				}}
			>
				{foldedDraft ? <DraftIcon /> : <AgreementIcon />}
				共享约定
				{foldedDraft && <span className="file-count">编辑中</span>}
			</button>
			<span
				className="context-compact-text sr-only"
				data-empty={written ? "false" : "true"}
				aria-live="polite"
			>
				{!loaded ? "" : written ? preview : "还没写眼前这一步"}
			</span>
			{open && (
				<div className="context-body" id={panelId} ref={bodyRef}>
					{!stale && error !== null && (
						<p className="field-error" role="alert">
							{error}
						</p>
					)}
					<div className="context-focus-block" data-section="focus">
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
							<form className="context-editor" onSubmit={onSubmit}>
								{comparison}
								<label className="field">
									<span className="sr-only">眼前这一步</span>
									<textarea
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
								{actions}
							</form>
						) : (
							<p
								className="context-focus"
								data-empty={written ? "false" : "true"}
							>
								{written ? context.focus : "还没写"}
							</p>
						)}
					</div>
					{sections.map((section) => (
						<div
							className="context-section"
							key={section.id}
							data-section={section.id}
						>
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
								<form className="context-editor" onSubmit={onSubmit}>
									{comparison}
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
									{actions}
								</form>
							) : editor.kind === "list" && editor.field === section.id ? (
								<form className="context-editor" onSubmit={onSubmit}>
									{comparison}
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
									{actions}
								</form>
							) : (
								<p className={section.text ? "context-prose" : "sr-only"}>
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
