import type { DeliveryId } from "@pupa/contract/ids.ts";
import { CreateDeliverableRequest } from "@pupa/contract/web-api.ts";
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
	deliverableFormLabel,
	detectDeliverableFromUrl,
	type LinkCategory,
	linkCategories,
	linkCategoryLabel,
	type NonFileKind,
	nonFileKinds,
} from "./deliverables.ts";

interface RegisterDeliverableDialogProps {
	readonly deliveryId: DeliveryId;
	readonly onClose: () => void;
}

export function RegisterDeliverableDialog({
	deliveryId,
	onClose,
}: RegisterDeliverableDialogProps) {
	const kindGroupName = useId();
	const checkStatusName = useId();
	const [kind, setKind] = useState<NonFileKind>("code-ref");
	const [name, setName] = useState("");
	const [nameTouched, setNameTouched] = useState(false);
	const [lineageKey, setLineageKey] = useState("");
	const [summary, setSummary] = useState("");

	const [codeUrl, setCodeUrl] = useState("");
	const [provider, setProvider] = useState<CodeProvider>("github");
	const [repo, setRepo] = useState("");
	const [refName, setRefName] = useState("");
	const [commitSha, setCommitSha] = useState("");
	const [prNumber, setPrNumber] = useState("");

	const [command, setCommand] = useState("");
	const [checkStatus, setCheckStatus] = useState<"passed" | "failed">("passed");
	const [checkSummary, setCheckSummary] = useState("");
	const [checkExcerpt, setCheckExcerpt] = useState("");

	const [linkUrl, setLinkUrl] = useState("");
	const [linkCategory, setLinkCategory] = useState<LinkCategory>("other");

	const [statement, setStatement] = useState("");

	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	function applyDetectedUrl(rawUrl: string) {
		const detected = detectDeliverableFromUrl(rawUrl);
		if (detected === undefined) {
			return;
		}
		if (detected.kind === "code-ref") {
			setKind("code-ref");
			setCodeUrl(detected.url);
			setProvider(detected.provider);
			setRepo(detected.repo);
			setRefName(detected.ref);
			setPrNumber(
				detected.prNumber === undefined ? "" : String(detected.prNumber),
			);
			setCommitSha(detected.commitSha ?? "");
			setLineageKey(detected.suggestedLineageKey);
			if (!nameTouched || name.trim() === "") {
				setName(detected.suggestedName);
			}
			return;
		}
		if (kind === "link") {
			setLinkCategory(detected.category);
			setLineageKey(detected.suggestedLineageKey);
			if (!nameTouched || name.trim() === "") {
				setName(detected.suggestedName);
			}
		}
	}

	async function onSubmit(event: FormEvent) {
		event.preventDefault();
		if (submitting) {
			return;
		}
		setError(null);

		let source: NonFileArtifactSource;
		let defaultName = "";
		let lineageSeed = "";

		if (kind === "code-ref") {
			const trimmedRepo = repo.trim();
			const trimmedRef = refName.trim();
			const trimmedSha = commitSha.trim().toLowerCase();
			const trimmedPr = prNumber.trim();
			const parsedPr = trimmedPr === "" ? undefined : Number(trimmedPr);
			if (
				parsedPr !== undefined &&
				(!Number.isInteger(parsedPr) || parsedPr <= 0)
			) {
				setError("PR 编号须为正整数。");
				return;
			}
			source = {
				kind: "code-ref",
				provider,
				repo: trimmedRepo,
				ref: trimmedRef,
				...(trimmedSha === "" ? {} : { commitSha: trimmedSha }),
				...(parsedPr === undefined ? {} : { prNumber: parsedPr }),
				...(codeUrl.trim() === "" ? {} : { url: codeUrl.trim() }),
			};
			defaultName =
				parsedPr !== undefined
					? `PR #${parsedPr} · ${trimmedRepo}`
					: `${trimmedRepo} (${trimmedRef})`;
			lineageSeed =
				parsedPr !== undefined
					? `pr-${parsedPr}`
					: `${trimmedRepo}-${trimmedRef}`;
		} else if (kind === "check") {
			const trimmedCommand = command.trim();
			source = {
				kind: "check",
				command: trimmedCommand,
				status: checkStatus,
				summary: checkSummary.trim(),
				...(checkExcerpt.trim() === "" ? {} : { excerpt: checkExcerpt.trim() }),
			};
			defaultName = trimmedCommand;
			lineageSeed = trimmedCommand;
		} else if (kind === "link") {
			const trimmedUrl = linkUrl.trim();
			source = {
				kind: "link",
				url: trimmedUrl,
				category: linkCategory,
			};
			defaultName = trimmedUrl;
			lineageSeed = trimmedUrl;
		} else {
			const trimmedStatement = statement.trim();
			source = {
				kind: "decision",
				statement: trimmedStatement,
			};
			defaultName = trimmedStatement.slice(0, 48);
			lineageSeed = name.trim() || trimmedStatement.slice(0, 32);
		}

		const finalName = cleanArtifactName(name.trim() || defaultName);
		const finalLineageKey =
			lineageKey.trim() !== ""
				? cleanArtifactName(lineageKey.trim())
				: buildDeliverableLineageKey(kind, lineageSeed || finalName);

		const parsed = CreateDeliverableRequest.safeParse({
			lineageKey: finalLineageKey,
			name: finalName,
			source,
			...(summary.trim() === "" ? {} : { summary: summary.trim() }),
		});
		if (!parsed.success) {
			setError("请检查必填项、链接地址或提交哈希格式。");
			return;
		}

		setSubmitting(true);
		const result = await api.createDeliverable(deliveryId, parsed.data);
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
				<fieldset className="deliverable-kind-group">
					<legend className="field-label">交付形态</legend>
					<div className="deliverable-kind-options">
						{nonFileKinds.map((option) => (
							<label
								key={option}
								className="deliverable-kind-choice"
								data-selected={kind === option ? "true" : undefined}
							>
								<input
									type="radio"
									name={kindGroupName}
									value={option}
									checked={kind === option}
									disabled={submitting}
									onChange={() => {
										setKind(option);
										setLineageKey("");
										if (!nameTouched) {
											setName("");
										}
										setError(null);
									}}
								/>
								<span>{deliverableFormLabel(option)}</span>
							</label>
						))}
					</div>
				</fieldset>

				{kind === "code-ref" && (
					<>
						<label className="field">
							<span className="field-label">链接（可选）</span>
							<input
								type="url"
								className="input"
								value={codeUrl}
								maxLength={500}
								disabled={submitting}
								placeholder="粘贴 PR 或提交链接"
								onChange={(event) => {
									const next = event.target.value;
									setCodeUrl(next);
									applyDetectedUrl(next);
								}}
							/>
						</label>
						<div className="deliverable-row-two">
							<label className="field">
								<span className="field-label">平台</span>
								<select
									className="input"
									value={provider}
									disabled={submitting}
									onChange={(event) =>
										setProvider(event.target.value as CodeProvider)
									}
								>
									<option value="github">GitHub</option>
									<option value="gitlab">GitLab</option>
									<option value="git">Git</option>
								</select>
							</label>
							<label className="field">
								<span className="field-label">仓库</span>
								<input
									type="text"
									className="input"
									required
									maxLength={160}
									value={repo}
									disabled={submitting}
									placeholder="org/repo"
									onChange={(event) => setRepo(event.target.value)}
								/>
							</label>
						</div>
						<div className="deliverable-row-two">
							<label className="field">
								<span className="field-label">分支或引用</span>
								<input
									type="text"
									className="input"
									required
									maxLength={120}
									value={refName}
									disabled={submitting}
									placeholder="如 fix/auth"
									onChange={(event) => setRefName(event.target.value)}
								/>
							</label>
							<label className="field">
								<span className="field-label">PR 编号（可选）</span>
								<input
									type="text"
									inputMode="numeric"
									className="input"
									value={prNumber}
									disabled={submitting}
									placeholder="如 418"
									onChange={(event) => setPrNumber(event.target.value)}
								/>
							</label>
						</div>
						<label className="field">
							<span className="field-label">提交哈希（可选）</span>
							<input
								type="text"
								className="input"
								maxLength={40}
								value={commitSha}
								disabled={submitting}
								placeholder="7 到 40 位哈希"
								onChange={(event) => setCommitSha(event.target.value)}
							/>
						</label>
					</>
				)}

				{kind === "check" && (
					<>
						<label className="field">
							<span className="field-label">验证命令</span>
							<input
								type="text"
								className="input"
								required
								maxLength={240}
								value={command}
								disabled={submitting}
								placeholder="如 pnpm test"
								onChange={(event) => setCommand(event.target.value)}
							/>
						</label>
						<fieldset className="deliverable-kind-group">
							<legend className="field-label">结果</legend>
							<div className="deliverable-kind-options">
								<label
									className="deliverable-kind-choice"
									data-selected={checkStatus === "passed" ? "true" : undefined}
								>
									<input
										type="radio"
										name={checkStatusName}
										value="passed"
										checked={checkStatus === "passed"}
										disabled={submitting}
										onChange={() => setCheckStatus("passed")}
									/>
									<span>通过</span>
								</label>
								<label
									className="deliverable-kind-choice"
									data-selected={checkStatus === "failed" ? "true" : undefined}
								>
									<input
										type="radio"
										name={checkStatusName}
										value="failed"
										checked={checkStatus === "failed"}
										disabled={submitting}
										onChange={() => setCheckStatus("failed")}
									/>
									<span>失败</span>
								</label>
							</div>
						</fieldset>
						<label className="field">
							<span className="field-label">结果摘要</span>
							<input
								type="text"
								className="input"
								required
								maxLength={400}
								value={checkSummary}
								disabled={submitting}
								placeholder="如 42 项通过"
								onChange={(event) => setCheckSummary(event.target.value)}
							/>
						</label>
						<label className="field">
							<span className="field-label">详细输出（可选）</span>
							<textarea
								className="input"
								rows={3}
								maxLength={2000}
								value={checkExcerpt}
								disabled={submitting}
								placeholder="粘贴关键输出"
								onChange={(event) => setCheckExcerpt(event.target.value)}
							/>
						</label>
					</>
				)}

				{kind === "link" && (
					<>
						<label className="field">
							<span className="field-label">链接地址</span>
							<input
								type="url"
								className="input"
								required
								maxLength={500}
								value={linkUrl}
								disabled={submitting}
								placeholder="https://…"
								onChange={(event) => {
									const next = event.target.value;
									setLinkUrl(next);
									applyDetectedUrl(next);
								}}
							/>
						</label>
						<label className="field">
							<span className="field-label">类别</span>
							<select
								className="input"
								value={linkCategory}
								disabled={submitting}
								onChange={(event) =>
									setLinkCategory(event.target.value as LinkCategory)
								}
							>
								{linkCategories.map((option) => (
									<option key={option} value={option}>
										{linkCategoryLabel(option)}
									</option>
								))}
							</select>
						</label>
					</>
				)}

				{kind === "decision" && (
					<label className="field">
						<span className="field-label">结论内容</span>
						<textarea
							className="input"
							required
							rows={3}
							maxLength={1200}
							value={statement}
							disabled={submitting}
							placeholder="写明已确认的结论"
							onChange={(event) => setStatement(event.target.value)}
						/>
					</label>
				)}

				<label className="field">
					<span className="field-label">名称</span>
					<input
						type="text"
						className="input"
						required
						maxLength={artifactLimits.maxNameChars}
						value={name}
						disabled={submitting}
						placeholder="如 PR #418"
						onChange={(event) => {
							setName(event.target.value);
							setNameTouched(true);
						}}
					/>
				</label>

				<label className="field">
					<span className="field-label">补充说明（可选）</span>
					<input
						type="text"
						className="input"
						maxLength={400}
						value={summary}
						disabled={submitting}
						placeholder="一句补充说明"
						onChange={(event) => setSummary(event.target.value)}
					/>
				</label>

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
