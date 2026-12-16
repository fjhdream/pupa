import type { DeliveryId } from "@pupa/contract/ids.ts";
import type { CreateDeliverableRequest } from "@pupa/contract/web-api.ts";
import {
	artifactLimits,
	cleanArtifactName,
	type NonFileArtifactSource,
} from "@pupa/contract/workspaces.ts";
import { type FormEvent, useId, useState } from "react";
import { api, errorText } from "../../api.ts";
import { Dialog } from "../../Dialog.tsx";
import { Spinner } from "../../icons.tsx";
import {
	buildDeliverableLineageKey,
	type CodeProvider,
	codeRefLineageKey,
	deliverableFormLabel,
	detectDeliverableFromUrl,
	type LinkCategory,
	linkCategories,
	linkCategoryLabel,
	linkLineageKey,
	type NonFileKind,
	nonFileKinds,
	safeHttpUrl,
} from "./deliverables.ts";

interface RegisterDeliverableDialogProps {
	readonly deliveryId: DeliveryId;
	readonly onClose: () => void;
}

interface FormState {
	kind: NonFileKind;
	name: string;
	nameTouched: boolean;
	lineageKey: string;
	summary: string;
	codeUrl: string;
	provider: CodeProvider;
	repo: string;
	refName: string;
	commitSha: string;
	prNumber: string;
	command: string;
	checkStatus: "passed" | "failed" | null;
	checkSummary: string;
	checkExcerpt: string;
	linkUrl: string;
	linkCategory: LinkCategory;
	statement: string;
}

const initialForm: FormState = {
	kind: "code-ref",
	name: "",
	nameTouched: false,
	lineageKey: "",
	summary: "",
	codeUrl: "",
	provider: "github",
	repo: "",
	refName: "",
	commitSha: "",
	prNumber: "",
	command: "",
	checkStatus: null,
	checkSummary: "",
	checkExcerpt: "",
	linkUrl: "",
	linkCategory: "other",
	statement: "",
};

const invalidFormMessage = "请检查必填项、链接地址或提交哈希格式。";

function SelectField<T extends string>({
	label,
	value,
	disabled,
	options,
	onChange,
}: {
	readonly label: string;
	readonly value: T;
	readonly disabled: boolean;
	readonly options: ReadonlyArray<readonly [T, string]>;
	readonly onChange: (next: T) => void;
}) {
	return (
		<label className="field">
			<span className="field-label">{label}</span>
			<select
				className="input"
				value={value}
				disabled={disabled}
				onChange={(e) => onChange(e.target.value as T)}
			>
				{options.map(([option, text]) => (
					<option key={option} value={option}>
						{text}
					</option>
				))}
			</select>
		</label>
	);
}

function TextField({
	label,
	value,
	onChange,
	disabled,
	placeholder,
	maxLength,
	required,
	type = "text",
	inputMode,
	multiline,
}: {
	readonly label: string;
	readonly value: string;
	readonly onChange: (next: string) => void;
	readonly disabled: boolean;
	readonly placeholder: string;
	readonly maxLength?: number;
	readonly required?: boolean;
	readonly type?: "text" | "url";
	readonly inputMode?: "numeric";
	readonly multiline?: boolean;
}) {
	const id = useId();
	return (
		<label className="field" htmlFor={id}>
			<span className="field-label">{label}</span>
			{multiline ? (
				<textarea
					id={id}
					className="input"
					rows={3}
					required={required}
					maxLength={maxLength}
					value={value}
					disabled={disabled}
					placeholder={placeholder}
					onChange={(e) => onChange(e.target.value)}
				/>
			) : (
				<input
					id={id}
					type={type}
					inputMode={inputMode}
					className="input"
					required={required}
					maxLength={maxLength}
					value={value}
					disabled={disabled}
					placeholder={placeholder}
					onChange={(e) => onChange(e.target.value)}
				/>
			)}
		</label>
	);
}

function RadioGroup<T extends string>({
	legend,
	name,
	value,
	disabled,
	options,
	onChange,
}: {
	readonly legend: string;
	readonly name: string;
	readonly value: T | null;
	readonly disabled: boolean;
	readonly options: ReadonlyArray<readonly [T, string]>;
	readonly onChange: (next: T) => void;
}) {
	return (
		<fieldset className="deliverable-kind-group">
			<legend className="field-label">{legend}</legend>
			<div className="deliverable-kind-options">
				{options.map(([option, text]) => (
					<label
						key={option}
						className="deliverable-kind-choice"
						data-selected={value === option ? "true" : undefined}
					>
						<input
							type="radio"
							required
							name={name}
							value={option}
							checked={value === option}
							disabled={disabled}
							onChange={() => onChange(option)}
						/>
						<span>{text}</span>
					</label>
				))}
			</div>
		</fieldset>
	);
}

const providerOptions: ReadonlyArray<readonly [CodeProvider, string]> = [
	["github", "GitHub"],
	["gitlab", "GitLab"],
	["git", "Git"],
];
const categoryOptions = linkCategories.map(
	(c) => [c, linkCategoryLabel(c)] as const,
);
const kindOptions = nonFileKinds.map(
	(k) => [k, deliverableFormLabel(k)] as const,
);
const statusOptions = [
	["passed", "通过"],
	["failed", "失败"],
] as const;

export function RegisterDeliverableDialog({
	deliveryId,
	onClose,
}: RegisterDeliverableDialogProps) {
	const kindGroupName = useId();
	const checkStatusName = useId();
	const [form, setForm] = useState<FormState>(initialForm);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	function set<K extends keyof FormState>(key: K, value: FormState[K]) {
		setForm((prev) => ({ ...prev, [key]: value }));
	}

	function onUrlChange(field: "codeUrl" | "linkUrl", rawUrl: string) {
		const detected = detectDeliverableFromUrl(rawUrl);
		setForm((prev) => {
			const next: FormState = { ...prev, [field]: rawUrl };
			if (detected === undefined) return next;
			const autoName = !prev.nameTouched || prev.name.trim() === "";
			if (detected.kind === "code-ref") {
				return {
					...next,
					kind: "code-ref",
					codeUrl: detected.url,
					provider: detected.provider,
					repo: detected.repo,
					refName: detected.ref,
					prNumber:
						detected.prNumber === undefined ? "" : String(detected.prNumber),
					commitSha: detected.commitSha ?? "",
					lineageKey: detected.suggestedLineageKey,
					...(autoName ? { name: detected.suggestedName } : {}),
				};
			}
			if (prev.kind === "link") {
				return {
					...next,
					linkCategory: detected.category,
					lineageKey: detected.suggestedLineageKey,
					...(autoName ? { name: detected.suggestedName } : {}),
				};
			}
			return next;
		});
	}

	async function onSubmit(event: FormEvent) {
		event.preventDefault();
		if (submitting) return;
		setError(null);

		let source: NonFileArtifactSource;
		let defaultName = "";
		let lineageSeed = "";
		let computedLineageKey = "";

		if (form.kind === "code-ref") {
			const repo = form.repo.trim();
			const ref = form.refName.trim();
			const sha = form.commitSha.trim().toLowerCase();
			const prText = form.prNumber.trim();
			const prNumber = prText === "" ? undefined : Number(prText);
			if (
				prNumber !== undefined &&
				(!Number.isInteger(prNumber) || prNumber <= 0)
			) {
				setError("PR 编号须为正整数。");
				return;
			}
			const rawUrl = form.codeUrl.trim();
			const url = rawUrl === "" ? undefined : safeHttpUrl(rawUrl);
			if (
				repo === "" ||
				repo.length > 160 ||
				ref === "" ||
				ref.length > 120 ||
				(sha !== "" && !/^[0-9a-f]{7,40}$/.test(sha)) ||
				(rawUrl !== "" && url === undefined)
			) {
				setError(invalidFormMessage);
				return;
			}
			source = {
				kind: "code-ref",
				provider: form.provider,
				repo,
				ref,
				...(sha === "" ? {} : { commitSha: sha }),
				...(prNumber === undefined ? {} : { prNumber }),
				...(url === undefined ? {} : { url }),
			};
			defaultName =
				prNumber !== undefined
					? `PR #${prNumber} · ${repo}`
					: `${repo} (${ref})`;
			computedLineageKey = codeRefLineageKey(
				form.provider,
				repo,
				prNumber !== undefined
					? `${form.provider === "gitlab" ? "mr" : "pr"}-${prNumber}`
					: ref,
			);
		} else if (form.kind === "check") {
			if (form.checkStatus === null) {
				setError("请选择验证结果。");
				return;
			}
			const command = form.command.trim();
			const checkSummary = form.checkSummary.trim();
			const excerpt = form.checkExcerpt.trim();
			if (
				command === "" ||
				command.length > 240 ||
				checkSummary === "" ||
				checkSummary.length > 400 ||
				excerpt.length > 2000
			) {
				setError(invalidFormMessage);
				return;
			}
			source = {
				kind: "check",
				command,
				status: form.checkStatus,
				summary: checkSummary,
				...(excerpt === "" ? {} : { excerpt }),
			};
			defaultName = command;
			lineageSeed = command;
		} else if (form.kind === "link") {
			const url = safeHttpUrl(form.linkUrl);
			if (url === undefined) {
				setError(invalidFormMessage);
				return;
			}
			source = { kind: "link", url, category: form.linkCategory };
			defaultName = url;
			computedLineageKey = linkLineageKey(url);
		} else {
			const statement = form.statement.trim();
			if (statement === "" || statement.length > 1200) {
				setError(invalidFormMessage);
				return;
			}
			source = { kind: "decision", statement };
			defaultName = statement.slice(0, 48);
			lineageSeed = form.name.trim() || statement.slice(0, 32);
		}

		const summary = form.summary.trim();
		if (summary.length > 400) {
			setError(invalidFormMessage);
			return;
		}
		const finalName = cleanArtifactName(form.name.trim() || defaultName);
		const finalLineageKey =
			computedLineageKey !== ""
				? computedLineageKey
				: form.lineageKey.trim() !== ""
					? cleanArtifactName(form.lineageKey.trim())
					: buildDeliverableLineageKey(form.kind, lineageSeed || finalName);
		const body: CreateDeliverableRequest = {
			lineageKey: finalLineageKey,
			name: finalName,
			source,
			...(summary === "" ? {} : { summary }),
		};

		setSubmitting(true);
		const result = await api.createDeliverable(deliveryId, body);
		setSubmitting(false);
		if (!result.ok) {
			setError(errorText(result.error));
			return;
		}
		onClose();
	}

	return (
		<Dialog title="登记交付物" onClose={onClose}>
			<form className="deliverable-form" onSubmit={(e) => void onSubmit(e)}>
				<RadioGroup
					legend="交付形态"
					name={kindGroupName}
					value={form.kind}
					disabled={submitting}
					options={kindOptions}
					onChange={(option) => {
						setForm((prev) => ({
							...prev,
							kind: option,
							lineageKey: "",
							...(prev.nameTouched ? {} : { name: "" }),
						}));
						setError(null);
					}}
				/>

				{form.kind === "code-ref" && (
					<>
						<TextField
							label="链接（可选）"
							type="url"
							value={form.codeUrl}
							maxLength={500}
							disabled={submitting}
							placeholder="粘贴 PR 或提交链接"
							onChange={(v) => onUrlChange("codeUrl", v)}
						/>
						<div className="deliverable-row-two">
							<SelectField
								label="平台"
								value={form.provider}
								disabled={submitting}
								options={providerOptions}
								onChange={(v) => set("provider", v)}
							/>
							<TextField
								label="仓库"
								required
								maxLength={160}
								value={form.repo}
								disabled={submitting}
								placeholder="org/repo"
								onChange={(v) => set("repo", v)}
							/>
						</div>
						<div className="deliverable-row-two">
							<TextField
								label="分支或引用"
								required
								maxLength={120}
								value={form.refName}
								disabled={submitting}
								placeholder="如 fix/auth"
								onChange={(v) => set("refName", v)}
							/>
							<TextField
								label="PR 编号（可选）"
								inputMode="numeric"
								value={form.prNumber}
								disabled={submitting}
								placeholder="如 418"
								onChange={(v) => set("prNumber", v)}
							/>
						</div>
						<TextField
							label="提交哈希（可选）"
							maxLength={40}
							value={form.commitSha}
							disabled={submitting}
							placeholder="7 到 40 位哈希"
							onChange={(v) => set("commitSha", v)}
						/>
					</>
				)}

				{form.kind === "check" && (
					<>
						<TextField
							label="验证命令"
							required
							maxLength={240}
							value={form.command}
							disabled={submitting}
							placeholder="如 pnpm test"
							onChange={(v) => set("command", v)}
						/>
						<RadioGroup
							legend="结果"
							name={checkStatusName}
							value={form.checkStatus}
							disabled={submitting}
							options={statusOptions}
							onChange={(next) => set("checkStatus", next)}
						/>
						<TextField
							label="结果摘要"
							required
							maxLength={400}
							value={form.checkSummary}
							disabled={submitting}
							placeholder="如 42 项通过"
							onChange={(v) => set("checkSummary", v)}
						/>
						<TextField
							label="详细输出（可选）"
							multiline
							maxLength={2000}
							value={form.checkExcerpt}
							disabled={submitting}
							placeholder="粘贴关键输出"
							onChange={(v) => set("checkExcerpt", v)}
						/>
					</>
				)}

				{form.kind === "link" && (
					<>
						<TextField
							label="链接地址"
							type="url"
							required
							maxLength={500}
							value={form.linkUrl}
							disabled={submitting}
							placeholder="https://…"
							onChange={(v) => onUrlChange("linkUrl", v)}
						/>
						<SelectField
							label="类别"
							value={form.linkCategory}
							disabled={submitting}
							options={categoryOptions}
							onChange={(v) => set("linkCategory", v)}
						/>
					</>
				)}

				{form.kind === "decision" && (
					<TextField
						label="结论内容"
						multiline
						required
						maxLength={1200}
						value={form.statement}
						disabled={submitting}
						placeholder="写明已确认的结论"
						onChange={(v) => set("statement", v)}
					/>
				)}

				<TextField
					label="名称"
					required
					maxLength={artifactLimits.maxNameChars}
					value={form.name}
					disabled={submitting}
					placeholder="如 PR #418"
					onChange={(v) =>
						setForm((prev) => ({
							...prev,
							name: v,
							nameTouched: true,
						}))
					}
				/>

				<TextField
					label="补充说明（可选）"
					maxLength={400}
					value={form.summary}
					disabled={submitting}
					placeholder="一句补充说明"
					onChange={(v) => set("summary", v)}
				/>

				{error !== null && (
					<p className="field-error" role="alert">
						{error}
					</p>
				)}

				<div className="dialog-actions">
					<button
						type="button"
						className="button"
						disabled={submitting}
						onClick={onClose}
					>
						取消
					</button>
					<button
						type="submit"
						className="button button-primary"
						disabled={submitting}
					>
						{submitting && <Spinner />}
						{submitting ? "登记中…" : "登记"}
					</button>
				</div>
			</form>
		</Dialog>
	);
}
