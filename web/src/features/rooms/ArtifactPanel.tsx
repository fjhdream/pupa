import type { Member } from "@pupa/contract/events.ts";
import type { ArtifactId, DeliveryId, MemberId } from "@pupa/contract/ids.ts";
import {
	type AcceptedArtifact,
	latestArtifacts,
	type RoomArtifactRecord,
	type RoomState,
} from "@pupa/contract/room.ts";
import { artifactLimits } from "@pupa/contract/workspaces.ts";
import {
	type ChangeEvent,
	type MouseEvent,
	useId,
	useRef,
	useState,
} from "react";
import { api, errorText } from "../../api.ts";
import { formatBytes } from "../../format.ts";
import {
	CheckIcon,
	ChevronIcon,
	DocumentIcon,
	DownloadIcon,
	Spinner,
	UploadIcon,
} from "../../icons.tsx";
import { Time } from "./MessageRow.tsx";

const saveBlob = (blob: Blob, name: string) => {
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = name;
	document.body.append(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
};

const DownloadLink = ({
	deliveryId,
	artifact,
	onError,
}: {
	deliveryId: DeliveryId;
	artifact: RoomArtifactRecord;
	onError: (message: string | null) => void;
}) => {
	const [saving, setSaving] = useState(false);
	const download = async (event: MouseEvent<HTMLAnchorElement>) => {
		event.preventDefault();
		if (saving) return;
		setSaving(true);
		onError(null);
		const result = await api.downloadArtifact(deliveryId, artifact.id);
		setSaving(false);
		if (!result.ok) {
			onError(errorText(result.error));
			return;
		}
		saveBlob(result.value, artifact.name);
	};

	return (
		<a
			className="button button-small"
			href={api.artifactUrl(deliveryId, artifact.id)}
			download={artifact.name}
			aria-busy={saving}
			onClick={(event) => void download(event)}
		>
			{saving ? <Spinner /> : <DownloadIcon />}
			{saving ? "下载中…" : "下载"}
		</a>
	);
};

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
	canAccept,
}: {
	deliveryId: DeliveryId;
	artifact: RoomArtifactRecord;
	at: string;
	memberById: ReadonlyMap<MemberId, Member>;
	accepted: AcceptedArtifact | undefined;
	canAccept: boolean;
}) => {
	const [accepting, setAccepting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const creator = memberById.get(artifact.createdBy);
	const isAccepted = accepted?.artifactId === artifact.id;

	const accept = async () => {
		setAccepting(true);
		setError(null);
		const result = await api.acceptArtifact(deliveryId, artifact.id);
		setAccepting(false);
		if (!result.ok) setError(errorText(result.error));
	};

	return (
		<article className="artifact-event" aria-label={`产物 ${artifact.name}`}>
			<div className="artifact-event-main">
				<span className="artifact-event-icon" aria-hidden="true">
					<DocumentIcon />
				</span>
				<div className="artifact-event-body">
					<div className="artifact-event-title-row">
						<span className="artifact-name" title={artifact.name}>
							{artifact.name}
						</span>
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
						onError={setError}
					/>
					{!isAccepted && canAccept && (
						<button
							type="button"
							className="button button-small"
							disabled={accepting}
							onClick={() => void accept()}
						>
							{accepting ? <Spinner /> : <CheckIcon />}
							{accepting ? "采纳中…" : "采纳为终稿"}
						</button>
					)}
				</div>
			</div>
			{error !== null && (
				<p className="form-error artifact-error" role="alert">
					{error}
				</p>
			)}
		</article>
	);
};

export const ArtifactPanel = ({
	deliveryId,
	state,
	memberById,
	canAccept,
}: {
	deliveryId: DeliveryId;
	state: RoomState;
	memberById: ReadonlyMap<MemberId, Member>;
	canAccept: boolean;
}) => {
	const panelId = useId();
	const fileInputRef = useRef<HTMLInputElement>(null);
	const [open, setOpen] = useState(false);
	const [summary, setSummary] = useState("");
	const [uploading, setUploading] = useState(false);
	const [acceptingId, setAcceptingId] = useState<ArtifactId | null>(null);
	const [error, setError] = useState<string | null>(null);

	const artifacts = latestArtifacts(state);
	const acceptedCount = state.acceptedArtifacts.size;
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
		setOpen(true);
	};

	const accept = async (artifactId: ArtifactId) => {
		setAcceptingId(artifactId);
		setError(null);
		const result = await api.acceptArtifact(deliveryId, artifactId);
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
				className="sr-only"
				aria-label="选择要上传的房间产物文件"
				disabled={uploading}
				onChange={(event) => void onFileSelected(event)}
			/>
			<div className="artifact-compact">
				<button
					type="button"
					className="artifact-compact-toggle"
					aria-expanded={open}
					aria-controls={open ? panelId : undefined}
					onClick={() => setOpen((value) => !value)}
				>
					<span className="context-compact-label">房间产物</span>
					<span
						className="context-compact-text"
						data-empty={artifacts.length === 0 ? "true" : "false"}
					>
						{previewText}
					</span>
					<span className="artifact-compact-chevron" aria-hidden="true">
						<ChevronIcon className={open ? "icon-up" : undefined} />
					</span>
				</button>
				<button
					type="button"
					className="button button-small artifact-upload-button"
					disabled={uploading}
					onClick={triggerUpload}
				>
					{uploading ? <Spinner /> : <UploadIcon />}
					{uploading ? "上传中…" : "上传文件"}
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
							选择文件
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
													<span className="artifact-name" title={artifact.name}>
														{artifact.name}
													</span>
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
														<span className="artifact-note-tag">
															v{previousAccepted.version} 为终稿
														</span>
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
												<button
													type="button"
													className="button button-small"
													disabled={acceptingId !== null}
													onClick={() => void accept(artifact.id)}
												>
													{accepting ? <Spinner /> : <CheckIcon />}
													{accepting ? "采纳中…" : "采纳为终稿"}
												</button>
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
