import {
	type ContextPatch,
	emptyContext,
	type ListField,
	type SharedContext,
} from "@pupa/contract/context.ts";
import type { DeliveryId, UserId } from "@pupa/contract/ids.ts";
import { PatchContextRequest } from "@pupa/contract/web-api.ts";
import {
	type FormEvent,
	type ReactNode,
	useId,
	useLayoutEffect,
	useRef,
	useSyncExternalStore,
} from "react";
import {
	api,
	type ClientError,
	errorText,
	isApiError,
	staleContextMessage,
} from "../../api.ts";
import { usePanelEscape } from "../../Dialog.tsx";
import { locale, t } from "../../i18n.ts";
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
import { patchesForList, saveListEdit, saveTextEdit } from "./context-edit.ts";
import { agreementSections, type SectionId } from "./context-view.ts";

interface Row {
	id: string;
	value: string;
}

type Editor =
	| { kind: "closed" }
	| { kind: "focus"; value: string; base: string }
	| { kind: "goal"; value: string; base: string }
	| { kind: "list"; field: ListField; items: Row[]; base: readonly string[] };

interface Draft {
	editor: Editor;
	review: "none" | "required" | "comparing";
	phase: "idle" | "saving" | "syncing";
	savedSeq?: number;
	error: ClientError | "tooLong" | null;
}

const closed: Draft = {
	editor: { kind: "closed" },
	review: "none",
	phase: "idle",
	error: null,
};

// A save can finish while another delivery is open.
const drafts = new Map<string, Draft>();
const listeners = new Set<() => void>();
function subscribe(notify: () => void) {
	listeners.add(notify);
	return () => {
		listeners.delete(notify);
	};
}

const sectionIcons = {
	goal: <TargetIcon />,
	constraints: <BanIcon />,
	decisions: <DecisionIcon />,
	openQuestions: <AskIcon />,
} satisfies Record<SectionId, ReactNode>;

function oneLine(text: string) {
	return text.replace(/\s+/g, " ").trim();
}

export function ContextCard({
	userId,
	loaded,
	lastSeq,
	deliveryId,
	context,
	open,
	setOpen,
}: {
	userId: UserId;
	deliveryId: DeliveryId;
	loaded: boolean;
	lastSeq: number;
	context: SharedContext;
	open: boolean;
	setOpen: (value: boolean) => void;
}) {
	const key = `${userId}:${deliveryId}`;
	function read() {
		return drafts.get(key) ?? closed;
	}
	const { editor, review, phase, error, savedSeq } = useSyncExternalStore(
		subscribe,
		read,
	);
	function update(changes: Partial<Draft>) {
		const draft = { ...read(), ...changes };
		if (draft.editor.kind === "closed") {
			drafts.delete(key);
		} else {
			drafts.set(key, draft);
		}
		for (const notify of listeners) {
			notify();
		}
	}
	function setEditor(editor: Editor) {
		return update({ editor });
	}
	const saving = phase !== "idle";
	const savingLabel =
		phase === "saving"
			? t("正在保存…", "Saving…")
			: t("等待同步…", "Waiting for sync…");
	const latestRef = useRef<HTMLDivElement>(null);
	const focusRow = useRef<number | null>(null);
	const toggleRef = useRef<HTMLButtonElement>(null);
	const bodyRef = useRef<HTMLDivElement>(null);
	const lastSection = useRef<string | null>(null);
	const panelId = useId();
	function nextRow(value = ""): Row {
		return { id: crypto.randomUUID(), value };
	}
	const preview = oneLine(context.focus);
	const written = preview !== "";
	// Creation and the opening step can arrive in separate frames. A legacy
	// delivery may have no patch at all. Only auto-edit a known empty step.
	const quickEdit = context !== emptyContext && !written;
	const sections = agreementSections(context);
	const foldedDraft = !open && editor.kind !== "closed";
	const actionLabel = !loaded
		? t("正在加载共享约定", "Loading shared context")
		: open
			? t("收起", "Collapse shared context")
			: editor.kind !== "closed"
				? t("继续编辑共享约定", "Resume editing shared context")
				: quickEdit
					? t("写一下", "Add current focus in shared context")
					: t("完整约定", "Show shared context");
	const actionTitle =
		!open && written && editor.kind === "closed"
			? t(`完整约定 · ${preview}`, `Show shared context · ${preview}`)
			: actionLabel;
	function closeEditor() {
		return update(closed);
	}
	function closePanel() {
		setOpen(false);
		toggleRef.current?.focus();
	}

	function openPanel() {
		if (editor.kind !== "closed") {
			setOpen(true);
			return;
		}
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
	}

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
	const stale = !saving && (decision?.ok === false || review === "required");
	useLayoutEffect(() => {
		if (
			!loaded ||
			phase !== "syncing" ||
			(savedSeq !== undefined && lastSeq < savedSeq)
		) {
			return;
		}
		const submittedVisible =
			editor.kind === "list"
				? patchesForList(
						editor.field,
						context[editor.field],
						editor.items.map((row) => row.value),
					).length === 0
				: editor.kind !== "closed" &&
					editor.value.trim() === context[editor.kind];
		if (submittedVisible) {
			closeEditor();
		} else if (savedSeq !== undefined || !decision?.ok) {
			update({ phase: "idle", review: "required" });
		}
	});

	useLayoutEffect(() => {
		if (focusRow.current === null) return;
		bodyRef.current
			?.querySelectorAll<HTMLInputElement>(".context-row input")
			[focusRow.current]?.focus();
		focusRow.current = null;
	});
	const comparing = !saving && !stale && review === "comparing";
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
		if (editor.kind !== "closed") {
			if (!bodyRef.current?.contains(document.activeElement)) {
				setOpen(false);
				return;
			}
			if (stale || comparing || !decision?.ok || decision.patches.length) {
				return closePanel();
			}
			closeEditor();
			return;
		}
		closePanel();
	});

	async function save(
		patches: ContextPatch[],
		base: {
			goal?: string;
			focus?: string;
			constraints?: readonly string[];
			decisions?: readonly string[];
			openQuestions?: readonly string[];
		},
	) {
		if (patches.length === 0) {
			closeEditor();
			return;
		}
		const parsed = PatchContextRequest.safeParse({ patches, base });
		if (!parsed.success) {
			update({ error: "tooLong" });
			return;
		}
		update({ phase: "saving", error: null });
		const result = await api.patchContext(deliveryId, parsed.data);
		if (result.ok) {
			update({ phase: "syncing", savedSeq: result.contextSeq });
		} else if (isApiError(result.error, "stale_context")) {
			update({ phase: "idle", review: "required" });
		} else {
			update({ phase: "idle", error: result.error });
		}
	}

	function onSubmit(event: FormEvent) {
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
			update({ review: "comparing", error: null });
			return;
		}
		void save(decision.patches, { [editing]: editor.base });
	}

	const comparison = stale ? (
		<p className="field-error" role="alert">
			{staleContextMessage()}
		</p>
	) : comparing && editor.kind !== "closed" ? (
		<div className="context-latest" tabIndex={-1} ref={latestRef} role="status">
			<span className="context-label">{t("最新内容", "Latest version")}</span>
			<p>
				{(editor.kind === "list" ? editor.base.join("\n") : editor.base) ||
					t("（空）", "(Empty)")}
			</p>
			<p className="context-hint">
				{t(
					"请在下方合并修改，保存会替换以上内容。",
					"Merge below to replace this version",
				)}
			</p>
		</div>
	) : null;
	const actions = (
		<div className="context-actions">
			{saving && (
				<span className="sr-only" role="status">
					{savingLabel}
				</span>
			)}
			<button
				type="submit"
				className="button button-primary button-small"
				disabled={saving}
			>
				{saving
					? savingLabel
					: stale
						? t("对照最新内容", "Compare with latest")
						: comparing
							? t("保存我的修改", "Save my changes")
							: t("保存", "Save")}
			</button>
			<button
				type="button"
				className="button button-small"
				onClick={closeEditor}
				disabled={saving}
			>
				{stale || comparing
					? t("放弃我的修改", "Discard my changes")
					: t("取消", "Cancel")}
			</button>
		</div>
	);

	return (
		<section
			className="context-card"
			aria-label={t("共享约定", "Shared context")}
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
					if (open) {
						closePanel();
					} else {
						openPanel();
					}
				}}
			>
				{foldedDraft ? <DraftIcon /> : <AgreementIcon />}
				<span className="tab-long">{t("共享约定", "Shared context")}</span>
				{locale() === "en" && (
					<span className="tab-short" aria-hidden="true">
						Context
					</span>
				)}
				{foldedDraft && (
					<span className="file-count">
						{saving ? savingLabel : t("编辑中", "Editing")}
					</span>
				)}
			</button>
			<span
				className="context-compact-text sr-only"
				data-empty={written ? "false" : "true"}
				aria-live="polite"
			>
				{!loaded
					? ""
					: written
						? preview
						: t("还没写眼前这一步", "No current focus yet")}
			</span>
			{open && (
				<div className="context-body" id={panelId} ref={bodyRef}>
					{!stale && error !== null && (
						<p className="field-error" role="alert">
							{error === "tooLong"
								? t(
										"最多 40 条，每条不超过 500 字。",
										"Use up to 40 items of 500 characters each.",
									)
								: errorText(error)}
						</p>
					)}
					<div className="context-focus-block" data-section="focus">
						<div className="context-section-head">
							<span className="context-label-row">
								<FlagIcon />
								<h2 className="context-label">
									{t("眼前这一步", "Current focus")}
								</h2>
							</span>
							{editor.kind === "closed" && (
								<EditButton
									label={t("修改眼前这一步", "Edit current focus")}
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
									<span className="sr-only">
										{t("眼前这一步", "Current focus")}
									</span>
									<textarea
										className="input"
										rows={3}
										value={editor.value}
										aria-label={t("眼前这一步", "Current focus")}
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
								{written ? context.focus : t("还没写", "Not set yet")}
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
										label={t(
											`修改${section.label}`,
											`Edit ${section.label.toLowerCase()}`,
										)}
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
										<span className="sr-only">{section.label}</span>
										<textarea
											className="input"
											rows={2}
											value={editor.value}
											aria-label={section.label}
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
												aria-label={t(
													`${section.label}，第 ${index + 1} 条`,
													`${section.label}, item ${index + 1}`,
												)}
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
												aria-label={t(
													`删除${section.label}第 ${index + 1} 条`,
													`Remove item ${index + 1} from ${section.label.toLowerCase()}`,
												)}
												disabled={saving}
												onClick={() => {
													if (saving) return;
													focusRow.current = Math.max(
														0,
														Math.min(index, editor.items.length - 2),
													);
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
												{t("删除", "Remove")}
											</button>
										</div>
									))}
									<button
										type="button"
										className="link-button"
										disabled={saving}
										onClick={() => {
											if (saving) return;
											focusRow.current = editor.items.length;
											setEditor({
												...editor,
												items: [...editor.items, nextRow()],
											});
										}}
									>
										{t("再加一条", "Add another")}
									</button>
									{actions}
								</form>
							) : (
								<p className={section.text ? "context-prose" : "sr-only"}>
									{section.text === "" ? t("还没有", "None yet") : section.text}
								</p>
							)}
						</div>
					))}
					{context.summary !== "" && editor.kind === "closed" && (
						<p className="context-summary">
							{t("整理（仅供阅读）：", "Summary (read only) · ")}
							{context.summary}
						</p>
					)}
				</div>
			)}
		</section>
	);
}

function EditButton({
	label,
	onClick,
}: {
	label: string;
	onClick: () => void;
}) {
	return (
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
}
