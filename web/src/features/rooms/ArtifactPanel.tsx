import type { Member } from "@pupa/contract/events.ts";
import type { ArtifactId, DeliveryId, MemberId } from "@pupa/contract/ids.ts";
import type {
	AcceptedArtifact,
	RoomArtifactRecord,
	RoomState,
} from "@pupa/contract/room.ts";
import { artifactLimits } from "@pupa/contract/workspaces.ts";
import { type ChangeEvent, useId, useRef, useState } from "react";
import { api, errorText } from "../../api.ts";
import { Dialog } from "../../Dialog.tsx";
import { formatBytes } from "../../format.ts";
import {
	CheckIcon,
	DocumentIcon,
	DownloadIcon,
	Spinner,
	UploadIcon,
} from "../../icons.tsx";
import { Time } from "./MessageRow.tsx";

const DownloadLink = ({
	deliveryId,
	artifact,
	onError,
}: {
	deliveryId: DeliveryId;
	artifact: RoomArtifactRecord;
	onError: (message: string | null) => void;
}) => (
	<a
		className="button button-small"
		href={api.artifactUrl(deliveryId, artifact.id)}
		download={artifact.name}
		onClick={(event) => {
			event.preventDefault();
			onError(null);
			void api.downloadArtifact(event.currentTarget.href).then((result) => {
				if (!result.ok) {
					onError(errorText(result.error));
					return;
				}
				const url = URL.createObjectURL(result.value);
				const link = document.createElement("a");
				link.href = url;
				link.download = artifact.name;
				link.click();
			});
		}}
	>
		<DownloadIcon />
		下载
	</a>
);

const acceptedTitle = (
	accepted: AcceptedArtifact,
	memberById: ReadonlyMap<MemberId, Member>,
) => {
	const who = memberById.get(accepted.acceptedBy)?.displayName;
	return who === undefined ? "已采纳为终稿" : `由 ${who} 采纳为终稿`;
};

export const ArtifactTimelineCard = ({
	deliveryId,
	artifact,
	at,
	memberById,
	accepted,
	selected,
	onPreview,
}: {
	deliveryId: DeliveryId;
	artifact: RoomArtifactRecord;
	at: string;
	memberById: ReadonlyMap<MemberId, Member>;
	accepted: AcceptedArtifact | undefined;
	selected: boolean;
	onPreview: (artifact: RoomArtifactRecord) => void;
}) => {
	const creator = memberById.get(artifact.createdBy);
	const isAccepted = accepted?.artifactId === artifact.id;
	const [downloadError, setDownloadError] = useState<string | null>(null);

	return (
		<article className="artifact-event" aria-label={`产物 ${artifact.name}`}>
			<div className="artifact-event-main">
				<span className="artifact-event-icon" aria-hidden="true">
					<DocumentIcon />
				</span>
				<div className="artifact-event-body">
					<div className="artifact-event-title-row">
						<button
							type="button"
							className="artifact-name"
							aria-current={selected ? "true" : undefined}
							title={artifact.name}
							aria-label={`预览 ${artifact.name} v${artifact.version}`}
							onClick={() => onPreview(artifact)}
						>
							{artifact.name}
						</button>
						<span className="artifact-version">v{artifact.version}</span>
						{isAccepted && (
							<span
								className="badge badge-accepted"
								title={acceptedTitle(accepted, memberById)}
							>
								终稿
							</span>
						)}
					</div>
					<div className="artifact-meta">
						<span>{formatBytes(artifact.source.bytes)}</span>
						<span>{creator?.displayName ?? "未知成员"} 发布</span>
						<Time at={at} />
					</div>
					{artifact.summary !== undefined && artifact.summary !== "" && (
						<p className="artifact-summary">{artifact.summary}</p>
					)}
				</div>
				<div className="artifact-actions">
					<DownloadLink
						deliveryId={deliveryId}
						artifact={artifact}
						onError={setDownloadError}
					/>
				</div>
			</div>
			{downloadError !== null && (
				<p className="form-error artifact-error" role="alert">
					{downloadError}
				</p>
			)}
		</article>
	);
};

export const CurrentFinal = ({
	artifact,
	onPreview,
}: {
	artifact: RoomArtifactRecord;
	onPreview: (artifact: RoomArtifactRecord) => void;
}) => (
	<button
		type="button"
		className="link-button proof-current"
		onClick={() => onPreview(artifact)}
	>
		查看当前终稿 v{artifact.version}
	</button>
);

export const AcceptButton = ({
	artifact,
	state,
	pending,
	disabled,
	className,
	onAccept,
}: {
	artifact: RoomArtifactRecord;
	state: RoomState;
	pending: boolean;
	disabled: boolean;
	className: string;
	onAccept: (
		artifactId: ArtifactId,
		expectedAcceptedArtifactId: ArtifactId | null,
	) => void;
}) => {
	const accepted = state.acceptedArtifacts.get(artifact.lineageKey);
	const current = accepted && state.artifacts.get(accepted.artifactId);
	const [confirmation, setConfirmation] = useState<AcceptedArtifact | null>(
		null,
	);
	if (accepted && !current) return <span role="status">无法核对当前终稿</span>;
	return (
		<>
			<button
				type="button"
				className={current ? `${className} proof-replace` : className}
				disabled={disabled}
				onClick={() =>
					accepted ? setConfirmation(accepted) : onAccept(artifact.id, null)
				}
			>
				{pending ? <Spinner /> : <CheckIcon />}
				{pending
					? "采纳中…"
					: current
						? `将 v${artifact.version} 设为终稿`
						: "采纳为终稿"}
			</button>
			{current && confirmation === accepted && (
				<Dialog
					title={`将 v${artifact.version} 设为终稿？`}
					onClose={() => setConfirmation(null)}
				>
					<div className="proof-change">
						<bdi>{artifact.name}</bdi>
						<p>
							<span>
								当前终稿 <strong>v{current.version}</strong>
							</span>
							<span aria-hidden="true">→</span>
							<span>
								新终稿 <strong>v{artifact.version}</strong>
							</span>
						</p>
						原版本仍可回看。
					</div>
					<form method="dialog" className="dialog-actions">
						<button type="submit" className="button">
							取消
						</button>
						<button
							type="button"
							className="button button-primary"
							disabled={disabled}
							onClick={(event) => {
								event.currentTarget.closest("dialog")?.close();
								onAccept(artifact.id, current.id);
							}}
						>
							设为终稿 v{artifact.version}
						</button>
					</form>
				</Dialog>
			)}
		</>
	);
};

export const ArtifactPanel = ({
	artifacts,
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
	artifacts: readonly RoomArtifactRecord[];
	open: boolean;
	setOpen: (value: boolean) => void;
	onPreview: (artifact: RoomArtifactRecord) => void;
}) => {
	const panelId = useId();
	const fileInputRef = useRef<HTMLInputElement>(null);

	const [summary, setSummary] = useState("");
	const [uploading, setUploading] = useState(false);
	const [acceptingId, setAcceptingId] = useState<ArtifactId | null>(null);
	const [error, setError] = useState<string | null>(null);

	const acceptedCount = artifacts.filter(
		(item) =>
			state.acceptedArtifacts.get(item.lineageKey)?.artifactId === item.id,
	).length;
	const previewText =
		artifacts.length === 0
			? "还没有产物，可上传任意文件"
			: acceptedCount > 0
				? `${artifacts.length} 份产物 · ${acceptedCount} 份已采纳`
				: `${artifacts.length} 份产物`;

	const triggerUpload = () => {
		if (uploading) return;
		fileInputRef.current?.click();
	};

	const onFileSelected = async (event: ChangeEvent<HTMLInputElement>) => {
		const file = event.target.files?.[0];
		event.target.value = "";
		if (file === undefined) return;
		if (file.size > artifactLimits.maxBytes) {
			setOpen(true);
			setError("文件超过 100 MB 上限，无法上传。");
			return;
		}
		setUploading(true);
		setError(null);
		const result = await api.uploadArtifact(deliveryId, file, summary);
		setUploading(false);
		if (!result.ok) {
			setOpen(true);
			setError(errorText(result.error));
			return;
		}
		setSummary("");
	};

	const accept = async (
		artifactId: ArtifactId,
		expectedAcceptedArtifactId: ArtifactId | null,
	) => {
		setAcceptingId(artifactId);
		setError(null);
		const result = await api.acceptArtifact(deliveryId, artifactId, {
			expectedAcceptedArtifactId,
		});
		setAcceptingId(null);
		if (!result.ok) setError(errorText(result.error));
	};

	return (
		<section
			className="artifact-card"
			aria-label="房间产物"
			data-expanded={open ? "true" : "false"}
		>
			<input
				ref={fileInputRef}
				type="file"
				hidden
				aria-label="选择要上传的房间产物文件"
				disabled={uploading}
				onChange={(event) => void onFileSelected(event)}
			/>
			<div className="artifact-compact">
				<button
					type="button"
					className="artifact-compact-toggle"
					aria-label={`房间产物 · 交付文件 · ${previewText}`}
					title={previewText}
					aria-expanded={open}
					aria-controls={open ? panelId : undefined}
					onClick={() => setOpen(!open)}
				>
					交付文件<span className="file-count">{artifacts.length}</span>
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
							disabled={uploading}
							placeholder="上传说明（可选，例如：第三版评审稿）"
							aria-label="产物上传说明"
							onChange={(event) => setSummary(event.target.value)}
						/>
						<button
							type="button"
							className="button button-small"
							disabled={uploading}
							onClick={triggerUpload}
						>
							{uploading ? <Spinner /> : <UploadIcon />}
							{uploading ? "上传中…" : "上传文件"}
						</button>
					</div>
					{error !== null && (
						<p className="field-error" role="alert">
							{error}
						</p>
					)}
					{artifacts.length === 0 ? (
						<p className="artifact-empty">
							还没有产物。支持上传
							PPT、Word、PDF、音视频、图片、代码压缩包等任意文件，Agent
							也可以发布产物到这里。
						</p>
					) : (
						<ul className="artifact-list" aria-label="最新产物列表">
							{artifacts.map((artifact) => {
								const creator = memberById.get(artifact.createdBy);
								const accepted = state.acceptedArtifacts.get(
									artifact.lineageKey,
								);
								const isAccepted = accepted?.artifactId === artifact.id;
								const previousAccepted =
									accepted !== undefined && !isAccepted
										? state.artifacts.get(accepted.artifactId)
										: undefined;
								const accepting = acceptingId === artifact.id;
								return (
									<li key={artifact.id} className="artifact-row">
										<div className="artifact-row-main">
											<span className="artifact-row-icon" aria-hidden="true">
												<DocumentIcon />
											</span>
											<div className="artifact-row-text">
												<div className="artifact-event-title-row">
													<button
														type="button"
														className="artifact-name"
														title={artifact.name}
														aria-label={`预览 ${artifact.name} v${artifact.version}`}
														onClick={() => onPreview(artifact)}
													>
														{artifact.name}
													</button>
													<span className="artifact-version">
														v{artifact.version}
													</span>
													{isAccepted && (
														<span
															className="badge badge-accepted"
															title={acceptedTitle(accepted, memberById)}
														>
															已采纳
														</span>
													)}
													{previousAccepted !== undefined && (
														<CurrentFinal
															artifact={previousAccepted}
															onPreview={onPreview}
														/>
													)}
												</div>
												<div className="artifact-meta">
													<span>{formatBytes(artifact.source.bytes)}</span>
													<span
														className="artifact-media-type"
														title={artifact.source.mediaType}
													>
														{artifact.source.mediaType}
													</span>
													{creator !== undefined && (
														<span>{creator.displayName}</span>
													)}
													<Time at={artifact.publishedAt} />
												</div>
												{artifact.summary !== undefined &&
													artifact.summary !== "" && (
														<p className="artifact-summary">
															{artifact.summary}
														</p>
													)}
											</div>
										</div>
										<div className="artifact-actions">
											<DownloadLink
												deliveryId={deliveryId}
												artifact={artifact}
												onError={setError}
											/>
											{!isAccepted && canAccept && (
												<AcceptButton
													className="button button-small"
													artifact={artifact}
													state={state}
													pending={accepting}
													disabled={acceptingId !== null}
													onAccept={accept}
												/>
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
};
