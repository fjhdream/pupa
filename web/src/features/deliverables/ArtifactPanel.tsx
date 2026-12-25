import type { Member } from "@pupa/contract/events.ts";
import type { ArtifactId, DeliveryId, MemberId } from "@pupa/contract/ids.ts";
import type {
	AcceptedArtifact,
	RoomArtifactRecord,
	RoomState,
} from "@pupa/contract/room.ts";
import {
	type ArtifactSource,
	artifactLimits,
} from "@pupa/contract/workspaces.ts";
import { type ChangeEvent, useId, useRef, useState } from "react";
import { api, type ClientError, errorText } from "../../api.ts";
import { Dialog } from "../../Dialog.tsx";
import { DownloadLink } from "../../DownloadLink.tsx";
import { locale, t } from "../../i18n.ts";
import {
	AlertIcon,
	ApproveIcon,
	BracketsIcon,
	CheckIcon,
	DecisionIcon,
	DocumentIcon,
	ExternalLinkIcon,
	LinkIcon,
	PlusIcon,
	ProofreadIcon,
	Spinner,
	UploadIcon,
} from "../../icons.tsx";
import { memberDisplayName } from "../../labels.ts";
import { Time } from "../../Time.tsx";
import { proofFormat } from "./artifact-proof.ts";
import {
	artifactMetaLine,
	artifactSecondaryExcerpt,
	deliverableKindLabel,
	externalUrlOf,
} from "./deliverables.ts";
import { RegisterDeliverableDialog } from "./RegisterDeliverableDialog.tsx";

function acceptedTitle(
	accepted: AcceptedArtifact,
	memberById: ReadonlyMap<MemberId, Member>,
) {
	const who = memberById.get(accepted.acceptedBy)?.displayName;
	return who === undefined
		? t("已采纳为终稿", "Approved as final")
		: t(`${who} 已采纳为终稿`, `${who} approved this version as final`);
}

interface ArtifactProps {
	artifact: RoomArtifactRecord;
	memberById: ReadonlyMap<MemberId, Member>;
	accepted: AcceptedArtifact | undefined;
	selected?: boolean;
	onPreview: (artifact: RoomArtifactRecord) => void;
}

export function DeliverableKindBadge({ source }: { source: ArtifactSource }) {
	return (
		<span
			className={
				source.kind === "check" && source.status === "failed"
					? "badge badge-kind badge-kind-failed"
					: "badge badge-kind"
			}
		>
			{deliverableKindLabel(source.kind)}
		</span>
	);
}

export function ArtifactKindIcon({ source }: { source: ArtifactSource }) {
	switch (source.kind) {
		case "file":
			return <DocumentIcon />;
		case "code-ref":
			return <BracketsIcon />;
		case "check":
			return source.status === "passed" ? <CheckIcon /> : <AlertIcon />;
		case "link":
			return <LinkIcon />;
		case "decision":
			return <DecisionIcon />;
		default: {
			const exhaustive: never = source;
			return exhaustive;
		}
	}
}

export function ExternalOpen({
	url,
	name,
	compact = true,
}: {
	url: string;
	name: string;
	compact?: boolean;
}) {
	return (
		<a
			className={compact ? "button button-small" : "button"}
			href={url}
			target="_blank"
			rel="noopener noreferrer"
			aria-label={t(`打开 ${name}`, `Open ${name}`)}
		>
			<ExternalLinkIcon />
			{t("打开链接", "Open link")}
		</a>
	);
}

function ArtifactLink({
	artifact,
	memberById,
	accepted,
	selected,
	onPreview,
}: ArtifactProps) {
	const metaId = useId();
	const excerpt = artifactSecondaryExcerpt(artifact.source, artifact.summary);
	const metaText = artifactMetaLine(artifact.source);
	const metaTitle =
		artifact.source.kind === "file" ? artifact.source.mediaType : undefined;
	return (
		<button
			type="button"
			className="artifact-name"
			aria-current={selected ? "true" : undefined}
			title={artifact.name}
			aria-label={t(
				`预览 ${artifact.name} v${artifact.version}`,
				`Preview ${artifact.name} v${artifact.version}`,
			)}
			aria-describedby={metaId}
			onClick={() => onPreview(artifact)}
		>
			{artifact.source.kind === "file" ? (
				<ProofreadIcon />
			) : (
				<ArtifactKindIcon source={artifact.source} />
			)}
			<span className="artifact-identity">
				<span className="artifact-title">
					<strong>{artifact.name}</strong>
					{artifact.source.kind !== "file" && (
						<DeliverableKindBadge source={artifact.source} />
					)}
					<span className="artifact-version">v{artifact.version}</span>
					{accepted?.artifactId === artifact.id && (
						<span
							className="badge badge-accepted"
							title={acceptedTitle(accepted, memberById)}
						>
							{t("终稿", "Final")}
						</span>
					)}
				</span>
				<span className="artifact-meta" id={metaId}>
					<span>
						{t(
							`${memberDisplayName(memberById, artifact.createdBy)} 发布`,
							`Published by ${memberDisplayName(memberById, artifact.createdBy)}`,
						)}
					</span>
					<Time at={artifact.publishedAt} />
					<span title={metaTitle}>{metaText}</span>
					{accepted?.artifactId === artifact.id && (
						<span className="sr-only">
							{acceptedTitle(accepted, memberById)}
						</span>
					)}
				</span>
				{excerpt && <span className="artifact-summary">{excerpt}</span>}
			</span>
		</button>
	);
}

export function Download({
	deliveryId,
	artifact,
	compact = true,
}: {
	deliveryId: DeliveryId;
	artifact: RoomArtifactRecord;
	compact?: boolean;
}) {
	return (
		<DownloadLink
			href={api.artifactUrl(deliveryId, artifact.id)}
			name={artifact.name}
			version={artifact.version}
			compact={compact}
		/>
	);
}

export function ArtifactTimelineCard({
	deliveryId,
	...props
}: ArtifactProps & { deliveryId: DeliveryId }) {
	const externalUrl = externalUrlOf(props.artifact.source);
	return (
		<article
			className="artifact-event"
			aria-label={t(
				`产物 ${props.artifact.name}`,
				`Deliverable ${props.artifact.name}`,
			)}
		>
			<ArtifactLink {...props} />
			{props.artifact.source.kind === "file" ? (
				<Download deliveryId={deliveryId} artifact={props.artifact} />
			) : (
				externalUrl !== undefined && (
					<ExternalOpen url={externalUrl} name={props.artifact.name} />
				)
			)}
		</article>
	);
}

export function CurrentFinal({
	artifact,
	onPreview,
	latest,
}: {
	artifact: RoomArtifactRecord;
	onPreview: (artifact: RoomArtifactRecord) => void;
	latest?: boolean;
}) {
	return (
		<button
			type="button"
			className="link-button proof-current"
			onClick={() => onPreview(artifact)}
		>
			{t(
				`查看当前终稿 v${artifact.version}`,
				`View final version v${artifact.version}`,
			)}
			{latest && t("（最新）", " (latest)")}
		</button>
	);
}

export function AcceptButton({
	artifact,
	latest = artifact,
	fileOnly = false,
	unavailable,
	state,
	pending,
	disabled,
	className,
	onAccept,
}: {
	artifact: RoomArtifactRecord;
	latest?: RoomArtifactRecord;
	fileOnly?: boolean;
	unavailable: boolean;
	state: RoomState;
	pending: boolean;
	disabled: boolean;
	className: string;
	onAccept: (
		artifactId: ArtifactId,
		expectedAcceptedArtifactId: ArtifactId | null,
		expectedLatestArtifactId: ArtifactId,
	) => void;
}) {
	const accepted = state.acceptedArtifacts.get(artifact.lineageKey);
	const current = accepted && state.artifacts.get(accepted.artifactId);
	const older = latest.id !== artifact.id;
	const confirm = current || older || unavailable;
	const [confirmation, setConfirmation] = useState<{
		accepted: AcceptedArtifact | undefined;
		latestId: ArtifactId;
	} | null>(null);
	if (accepted && !current) {
		return (
			<span role="status">
				{t("无法核对当前终稿", "Cannot verify the final version")}
			</span>
		);
	}
	return (
		<>
			<button
				type="button"
				className={confirm ? `${className} proof-replace` : className}
				disabled={disabled}
				onClick={() =>
					confirm
						? setConfirmation({ accepted, latestId: latest.id })
						: onAccept(artifact.id, null, latest.id)
				}
			>
				{pending ? <Spinner /> : <ApproveIcon />}
				{pending
					? t("采纳中…", "Approving…")
					: fileOnly
						? t(
								`仅设 v${artifact.version} 为文件终稿`,
								`Approve file v${artifact.version} only`,
							)
						: confirm
							? t(
									`将 v${artifact.version} 设为终稿`,
									`Set v${artifact.version} as final file version`,
								)
							: t("采纳为终稿", "Set as final file version")}
			</button>
			{confirmation?.latestId === latest.id &&
				confirmation.accepted === accepted && (
					<Dialog
						title={t(
							`将 v${artifact.version} 设为终稿？`,
							`Set v${artifact.version} as final file version?`,
						)}
						onClose={() => setConfirmation(null)}
					>
						<div className="proof-change">
							<bdi>{artifact.name}</bdi>
							<p>
								{current && (
									<>
										<span>
											{t("当前终稿", "Current final")}{" "}
											<strong>v{current.version}</strong>
										</span>
										<span aria-hidden="true">→</span>
									</>
								)}
								<span>
									{t("新终稿", "New final")}{" "}
									<strong>v{artifact.version}</strong>
								</span>
							</p>
							{older && (
								<p data-copy="recovery">
									{t(
										`已有新版 v${latest.version}，采纳旧版后新版仍待确认。`,
										`The newer v${latest.version} will remain in review if you approve this older version.`,
									)}
								</p>
							)}
							{unavailable && (
								<p data-copy="recovery">
									{t(
										"预览不可用，请确认已下载并核对原文件。",
										"No preview. Download and check the original before approving.",
									)}
								</p>
							)}
							{current &&
								t("原版本仍可回看。", "The prior version stays available.")}
						</div>
						<form method="dialog" className="dialog-actions">
							<button type="submit" className="button">
								{t("取消", "Cancel")}
							</button>
							<button
								type="button"
								className="button button-primary"
								disabled={disabled}
								onClick={(event) => {
									event.currentTarget.closest("dialog")?.close();
									onAccept(artifact.id, current?.id ?? null, latest.id);
								}}
							>
								{t(
									`设为终稿 v${artifact.version}`,
									`Set v${artifact.version} as final`,
								)}
							</button>
						</form>
					</Dialog>
				)}
		</>
	);
}

export function ArtifactPanel({
	artifacts,
	syncingEdition,
	unavailable,
	open,
	setOpen,
	deliveryId,
	state,
	memberById,
	canAccept,
	onPreview,
}: {
	deliveryId: DeliveryId;
	state: RoomState;
	memberById: ReadonlyMap<MemberId, Member>;
	canAccept: boolean;
	syncingEdition: boolean;
	artifacts: readonly RoomArtifactRecord[];
	unavailable: ReadonlySet<ArtifactId>;
	open: boolean;
	setOpen: (value: boolean) => void;
	onPreview: (artifact: RoomArtifactRecord) => void;
}) {
	const panelId = useId();
	const fileInputRef = useRef<HTMLInputElement>(null);

	const [summary, setSummary] = useState("");
	const [uploading, setUploading] = useState(false);
	const uploadDisabled = uploading || syncingEdition;
	const [registerOpen, setRegisterOpen] = useState(false);
	const returnTo = useRef<ArtifactId | null>(null);
	function focusAccepted(row: HTMLLIElement | null, id: ArtifactId) {
		if (!row || returnTo.current !== id) return;
		returnTo.current = null;
		if (document.activeElement === document.body) {
			row
				.querySelector<HTMLButtonElement>(".artifact-name")
				?.focus({ preventScroll: true });
		}
	}
	const [acceptingId, setAcceptingId] = useState<ArtifactId | null>(null);
	const [error, setError] = useState<
		ClientError | "tooLarge" | "changed" | null
	>(null);

	const acceptedCount = artifacts.filter(
		(item) =>
			state.acceptedArtifacts.get(item.lineageKey)?.artifactId === item.id,
	).length;
	const previewText =
		artifacts.length === 0
			? t("还没有产物", "No deliverables yet")
			: acceptedCount > 0
				? t(
						`${artifacts.length} 份产物 · ${acceptedCount} 份已采纳`,
						`${artifacts.length} ${artifacts.length === 1 ? "deliverable" : "deliverables"} · ${acceptedCount} approved`,
					)
				: t(
						`${artifacts.length} 份产物`,
						`${artifacts.length} ${artifacts.length === 1 ? "deliverable" : "deliverables"}`,
					);

	function triggerUpload() {
		if (uploadDisabled) return;
		fileInputRef.current?.click();
	}

	async function onFileSelected(event: ChangeEvent<HTMLInputElement>) {
		const file = event.target.files?.[0];
		event.target.value = "";
		if (file === undefined || uploadDisabled) return;
		if (file.size > artifactLimits.maxBytes) {
			setOpen(true);
			setError("tooLarge");
			return;
		}
		setUploading(true);
		setError(null);
		const result = await api.uploadArtifact(deliveryId, file, summary);
		setUploading(false);
		if (!result.ok) {
			setOpen(true);
			setError(result.error);
			return;
		}
		setSummary("");
	}

	async function accept(
		artifactId: ArtifactId,
		expectedAcceptedArtifactId: ArtifactId | null,
		expectedLatestArtifactId: ArtifactId,
	) {
		returnTo.current = artifactId;
		setAcceptingId(artifactId);
		setError(null);
		const result = await api.acceptArtifact(deliveryId, artifactId, {
			expectedAcceptedArtifactId,
			expectedLatestArtifactId,
		});
		setAcceptingId(null);
		if (!result.ok) {
			returnTo.current = null;
			setError(
				result.error.kind === "api" && result.error.code === "stale_acceptance"
					? "changed"
					: result.error,
			);
		}
	}

	return (
		<section
			className="artifact-card"
			aria-label={t("房间产物", "Deliverables")}
			data-expanded={open ? "true" : "false"}
		>
			<input
				ref={fileInputRef}
				type="file"
				hidden
				aria-label={t("选择要上传的房间产物文件", "Choose a file to upload")}
				disabled={uploadDisabled}
				onChange={(event) => void onFileSelected(event)}
			/>
			<div className="artifact-compact">
				<button
					type="button"
					className="artifact-compact-toggle"
					aria-label={t(
						`房间产物 · 交付文件 · ${previewText}`,
						`Files · Deliverables · ${previewText}`,
					)}
					title={previewText}
					aria-expanded={open}
					aria-controls={open ? panelId : undefined}
					onClick={() => setOpen(!open)}
				>
					<DocumentIcon />
					<span className="tab-long">{t("交付文件", "Deliverables")}</span>
					{locale() === "en" && (
						<span className="tab-short" aria-hidden="true">
							Files
						</span>
					)}
					{artifacts.length > 0 && (
						<span className="file-count">{artifacts.length}</span>
					)}
					<span className="sr-only">{previewText}</span>
				</button>
			</div>
			{open && (
				<div className="artifact-body" id={panelId}>
					<div className="artifact-upload-bar">
						<input
							type="text"
							className="input artifact-summary-input"
							value={summary}
							maxLength={400}
							disabled={uploadDisabled}
							placeholder={t("上传说明（可选）", "Optional note")}
							aria-label={t("产物上传说明", "Upload note")}
							onChange={(event) => setSummary(event.target.value)}
						/>
						<button
							type="button"
							className="button button-small"
							disabled={uploadDisabled}
							onClick={triggerUpload}
						>
							{uploading ? <Spinner /> : <UploadIcon />}
							{uploading
								? t("上传中…", "Uploading…")
								: t("上传文件", "Upload file")}
						</button>
						{canAccept && (
							<button
								type="button"
								className="button button-small"
								disabled={uploadDisabled}
								onClick={() => setRegisterOpen(true)}
							>
								<PlusIcon />
								{t("登记交付物", "Register deliverable")}
							</button>
						)}
					</div>
					{registerOpen && (
						<RegisterDeliverableDialog
							deliveryId={deliveryId}
							onClose={() => setRegisterOpen(false)}
						/>
					)}
					{error !== null && (
						<p className="field-error" role="alert">
							{error === "changed"
								? t(
										"文件版本或终稿已变更，请核对最新版本后重新确认。",
										"The latest or final file version changed. Check it before approving again.",
									)
								: error === "tooLarge"
									? t(
											"文件超过 100 MB 上限，无法上传。",
											"The file exceeds the 100 MB upload limit.",
										)
									: errorText(error)}
						</p>
					)}
					{artifacts.length === 0 ? (
						<p className="artifact-empty">
							{t("还没有交付文件", "No deliverables yet")}
						</p>
					) : (
						<ul
							className="artifact-list"
							aria-label={t("最新产物列表", "Latest deliverables")}
						>
							{artifacts.map((artifact) => {
								const accepted = state.acceptedArtifacts.get(
									artifact.lineageKey,
								);
								const isAccepted = accepted?.artifactId === artifact.id;
								const previousAccepted =
									accepted !== undefined && !isAccepted
										? state.artifacts.get(accepted.artifactId)
										: undefined;
								const accepting = acceptingId === artifact.id;
								const { name, source } = artifact;
								const fileFormat =
									source.kind === "file"
										? proofFormat(name, source.mediaType, source.bytes)
										: null;
								const externalUrl = externalUrlOf(source);
								return (
									<li
										key={artifact.id}
										className="artifact-row"
										ref={
											isAccepted
												? (row) => focusAccepted(row, artifact.id)
												: undefined
										}
									>
										<ArtifactLink
											artifact={artifact}
											memberById={memberById}
											accepted={accepted}
											onPreview={onPreview}
										/>
										{previousAccepted && (
											<CurrentFinal
												artifact={previousAccepted}
												onPreview={onPreview}
											/>
										)}
										<div className="artifact-actions">
											{source.kind === "file" ? (
												<>
													<Download
														deliveryId={deliveryId}
														artifact={artifact}
													/>
													{!isAccepted && canAccept && (
														<AcceptButton
															className="button button-small"
															artifact={artifact}
															state={state}
															unavailable={
																unavailable.has(artifact.id) ||
																(fileFormat !== null && "message" in fileFormat)
															}
															pending={accepting}
															disabled={syncingEdition || acceptingId !== null}
															onAccept={accept}
														/>
													)}
												</>
											) : (
												externalUrl !== undefined && (
													<ExternalOpen
														url={externalUrl}
														name={artifact.name}
													/>
												)
											)}
										</div>
									</li>
								);
							})}
						</ul>
					)}
				</div>
			)}
		</section>
	);
}
