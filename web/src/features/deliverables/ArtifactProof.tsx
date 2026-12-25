import type { Member } from "@pupa/contract/events.ts";
import type {
	ArtifactId,
	DeliveryId,
	EditionId,
	MemberId,
} from "@pupa/contract/ids.ts";
import {
	latestArtifactSeq,
	latestEdition,
	type RoomArtifactRecord,
	type RoomState,
} from "@pupa/contract/room.ts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, type ClientError, errorText } from "../../api.ts";
import { formatBytes, fullTimestamp, proofDate } from "../../format.ts";
import { locale, t } from "../../i18n.ts";
import {
	ApproveIcon,
	ChevronIcon,
	CrossIcon,
	Spinner,
	VersionsIcon,
} from "../../icons.tsx";
import { memberDisplayName } from "../../labels.ts";
import { MarkdownOrText } from "../../MarkdownOrText.tsx";
import type { Review } from "../../review.ts";
import {
	AcceptButton,
	ArtifactKindIcon,
	CurrentFinal,
	Download,
	ExternalOpen,
} from "./ArtifactPanel.tsx";
import { loadProof, type Preview, proofMarkdown } from "./artifact-proof.ts";
import {
	type ConfirmFinalizeSnapshot,
	FinalizeEditionDialog,
	ProofSheet,
} from "./ColophonDialogs.tsx";
import { DeliverableProofBody } from "./DeliverableProofBody.tsx";
import type { ColophonDraft } from "./DeliveryColophon.tsx";
import {
	defaultEditionSummary,
	deliverableKindLabel,
	draftSummary,
	externalUrlOf,
} from "./deliverables.ts";
import "./artifact-proof.css";

interface Props {
	deliveryId: DeliveryId;
	deliveryTitle?: string;
	state: RoomState;
	memberById: ReadonlyMap<MemberId, Member>;
	canAccept: boolean;
	artifact: RoomArtifactRecord;
	latestCount?: number;
	review?: Review;
	onSelect: (artifact: RoomArtifactRecord) => void;
	onPreviewResult: (id: ArtifactId, unavailable: boolean) => void;
	onOpenColophon?: () => void;
	onFinalized: (editionId: EditionId) => void;
	draft: ColophonDraft;
	saving: boolean;
	onSavingChange: (pending: boolean) => void;
	onReturnToColophon?: () => void;
	onClose: () => void;
	modal: boolean;
}

function original(text: string, reason: string) {
	return (
		<>
			<p className="proof-summary" role="status" data-copy="recovery">
				{t(`${reason}，仅显示原文。`, `${reason}. Showing plain text.`)}
			</p>
			<pre>{text}</pre>
		</>
	);
}

function UnrenderedProof({ text }: { text: string }) {
	return original(text, t("Markdown 排版失败", "Markdown rendering failed"));
}

type Proof = Preview | "failed";

function usePreview(url: string, artifact: RoomArtifactRecord) {
	const [result, setResult] = useState<{ url: string; body: Proof } | null>(
		null,
	);
	const isFile = artifact.source.kind === "file";
	const preview = isFile && result?.url === url ? result.body : null;
	const { name } = artifact;
	const bytes = artifact.source.kind === "file" ? artifact.source.bytes : 0;
	const mediaType =
		artifact.source.kind === "file" ? artifact.source.mediaType : "";
	useEffect(() => {
		if (!isFile || preview !== null) return;
		const controller = new AbortController();
		const { signal } = controller;
		function finish(body: Proof) {
			if (!signal.aborted) setResult({ url, body });
		}
		loadProof(url, name, mediaType, bytes, signal).then(finish, () =>
			finish("failed"),
		);
		return () => controller.abort();
	}, [isFile, url, name, mediaType, bytes, preview]);
	return { preview, retry: () => setResult(null) };
}

function PreviewBody({ preview, retry }: ReturnType<typeof usePreview>) {
	if (preview === "failed") {
		return (
			<div className="proof-notice">
				<p role="status" data-copy="recovery">
					{t(
						"预览加载失败，可重试或下载原文件。",
						"Preview failed. Retry or download the original.",
					)}
				</p>
				<button
					className="button"
					type="button"
					onClick={(event) => {
						event.currentTarget.closest("section")?.focus();
						retry();
					}}
				>
					{t("重新加载", "Retry")}
				</button>
			</div>
		);
	}
	if (!preview || "message" in preview) {
		return (
			<p role="status" className="proof-notice">
				{preview?.message ?? t("正在加载预览…", "Loading preview…")}
			</p>
		);
	}
	return (
		<div className="proof-content">
			{preview.format === "oversized" ? (
				original(
					preview.text,
					t("Markdown 文件超过 32 KB", "Markdown exceeds 32 KB"),
				)
			) : preview.format === "markdown" ? (
				<MarkdownOrText
					key={locale()}
					text={preview.text}
					options={proofMarkdown}
					Original={UnrenderedProof}
				/>
			) : (
				<pre>{preview.text}</pre>
			)}
		</div>
	);
}

function Accept({
	deliveryId,
	artifact,
	state,
	latest,
	fileOnly,
	onSavingChange,
	loading,
	unavailable,
}: Pick<Props, "deliveryId" | "artifact" | "state" | "onSavingChange"> & {
	latest: RoomArtifactRecord;
	fileOnly: boolean;
	loading: boolean;
	unavailable: boolean;
}) {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<ClientError | null>(null);
	const submittedLatest = useRef(latest.id);
	async function accept(
		artifactId: ArtifactId,
		expectedAcceptedArtifactId: ArtifactId | null,
		expectedLatestArtifactId: ArtifactId,
	) {
		setError(null);
		submittedLatest.current = expectedLatestArtifactId;
		setPending(true);
		onSavingChange(true);
		const result = await api.acceptArtifact(deliveryId, artifactId, {
			expectedAcceptedArtifactId,
			expectedLatestArtifactId,
		});
		onSavingChange(false);
		setPending(false);
		if (!result.ok) setError(result.error);
	}
	return (
		<>
			{error && (
				<span className="form-error" role="alert">
					{error.kind === "api" &&
					error.code === "stale_acceptance" &&
					latest.id !== submittedLatest.current
						? t(
								`已有新版 v${latest.version}，请核对后再采纳 v${artifact.version}。`,
								`Review v${latest.version} before approving v${artifact.version}.`,
							)
						: errorText(error)}
				</span>
			)}
			<AcceptButton
				className="button button-primary"
				artifact={artifact}
				latest={latest}
				fileOnly={fileOnly}
				unavailable={unavailable}
				state={state}
				pending={pending}
				disabled={pending || loading}
				onAccept={accept}
			/>
		</>
	);
}

interface PendingSingleFinalize {
	readonly snapshot: ConfirmFinalizeSnapshot;
	readonly acceptTarget: {
		readonly artifactId: ArtifactId;
		readonly expectedAcceptedArtifactId: ArtifactId | null;
	};
}

interface SingleFileFinalizeProps {
	readonly deliveryId: DeliveryId;
	readonly deliveryTitle: string;
	readonly artifact: RoomArtifactRecord;
	readonly state: RoomState;
	readonly alreadyAccepted: boolean;
	readonly primary: boolean;
	readonly onError: (error: ClientError | null) => void;
	readonly onFinalized: (editionId: EditionId) => void;
	readonly summary: string;
	readonly disabled: boolean;
	readonly onSavingChange: (pending: boolean) => void;
}

function SingleFileFinalizeButton({
	deliveryId,
	deliveryTitle,
	artifact,
	state,
	alreadyAccepted,
	primary,
	summary,
	disabled,
	onSavingChange,
	onError,
	onFinalized,
}: SingleFileFinalizeProps) {
	const [pending, setPending] = useState(false);
	const [confirmJob, setConfirmJob] = useState<PendingSingleFinalize | null>(
		null,
	);
	const currentEditionNumber = latestEdition(state)?.number ?? 0;
	const latestSeq = latestArtifactSeq(state);
	const currentAcceptedId =
		state.acceptedArtifacts.get(artifact.lineageKey)?.artifactId ?? null;
	useLayoutEffect(() => {
		if (confirmJob === null) return;
		const staleEdition =
			confirmJob.snapshot.expectedEditionNumber !== currentEditionNumber;
		const staleAccepted =
			confirmJob.acceptTarget.expectedAcceptedArtifactId !== currentAcceptedId;
		if (
			staleEdition ||
			staleAccepted ||
			confirmJob.snapshot.expectedLatestArtifactSeq !== latestSeq ||
			summary !== confirmJob.snapshot.summary ||
			disabled
		) {
			setConfirmJob(null);
		}
	}, [
		confirmJob,
		currentEditionNumber,
		currentAcceptedId,
		latestSeq,
		summary,
		disabled,
	]);

	async function runFinalize(job: PendingSingleFinalize) {
		if (pending || disabled) {
			return;
		}
		onError(null);
		setPending(true);
		onSavingChange(true);
		const finalized = await api.finalizeEdition(deliveryId, {
			summary: job.snapshot.summary,
			artifactIds: job.snapshot.artifactIds,
			expectedEditionNumber: job.snapshot.expectedEditionNumber,
			expectedLatestArtifactSeq: job.snapshot.expectedLatestArtifactSeq,
			acceptArtifacts: [job.acceptTarget],
		});
		onSavingChange(false);
		setPending(false);
		if (!finalized.ok) {
			onError(finalized.error);
			return;
		}
		onFinalized(finalized.value.edition.id);
	}

	function startFinalize() {
		if (pending || disabled) {
			return;
		}
		onError(null);
		const currentEdition = latestEdition(state);
		const existingAccepted = state.acceptedArtifacts.get(artifact.lineageKey);
		const existingArtifact =
			existingAccepted === undefined
				? undefined
				: state.artifacts.get(existingAccepted.artifactId);
		const replacingAccepted =
			!alreadyAccepted && existingAccepted !== undefined;
		const snapshot: ConfirmFinalizeSnapshot = {
			expectedEditionNumber: currentEdition?.number ?? 0,
			expectedLatestArtifactSeq: latestArtifactSeq(state),
			artifactIds: [artifact.id],
			summary,
			...(currentEdition === undefined
				? {}
				: { previousEditionNumber: currentEdition.number }),
			...(replacingAccepted
				? {
						replaceArtifact: {
							name: artifact.name,
							...(existingArtifact === undefined
								? {}
								: { previousVersion: existingArtifact.version }),
							nextVersion: artifact.version,
						},
					}
				: {}),
		};
		const job: PendingSingleFinalize = {
			snapshot,
			acceptTarget: {
				artifactId: artifact.id,
				expectedAcceptedArtifactId: existingAccepted?.artifactId ?? null,
			},
		};
		if (currentEdition !== undefined || replacingAccepted) {
			setConfirmJob(job);
		} else {
			void runFinalize(job);
		}
	}

	return (
		<>
			<button
				type="button"
				className={primary ? "button button-primary" : "button"}
				disabled={pending || disabled}
				onClick={startFinalize}
			>
				{pending ? (
					<Spinner />
				) : alreadyAccepted ? (
					<ApproveIcon />
				) : (
					<VersionsIcon />
				)}
				{pending
					? t("定稿中…", "Signing off…")
					: alreadyAccepted
						? t("定稿盖章", "Sign off")
						: t(
								`采纳 v${artifact.version} 并定稿交付`,
								`Approve v${artifact.version} and sign off`,
							)}
			</button>
			{confirmJob !== null && (
				<FinalizeEditionDialog
					deliveryTitle={deliveryTitle}
					snapshot={confirmJob.snapshot}
					busy={pending}
					onClose={() => setConfirmJob(null)}
					onConfirm={() => {
						const job = confirmJob;
						setConfirmJob(null);
						void runFinalize(job);
					}}
				/>
			)}
		</>
	);
}

export function ArtifactProof({
	deliveryId,
	deliveryTitle,
	state,
	memberById,
	canAccept,
	artifact,
	latestCount = 0,
	review,
	onSelect,
	onPreviewResult,
	onOpenColophon,
	onFinalized,
	draft,
	saving,
	onSavingChange,
	onReturnToColophon,
	onClose,
	modal,
}: Props) {
	const dialog = useRef<HTMLDialogElement>(null);
	const close = useRef<HTMLButtonElement>(null);

	const versions = [...state.artifacts.values()]
		.filter((item) => item.lineageKey === artifact.lineageKey)
		.sort((a, b) => b.version - a.version || b.seq - a.seq);
	const latest = versions[0] ?? artifact;
	const accepted = state.acceptedArtifacts.get(artifact.lineageKey);
	const final = accepted?.artifactId === artifact.id;
	const current =
		accepted && !final ? state.artifacts.get(accepted.artifactId) : undefined;
	const isFile = artifact.source.kind === "file";
	const url = api.artifactUrl(deliveryId, artifact.id);
	const proof = usePreview(url, artifact);
	const { preview } = proof;
	const unavailable =
		isFile &&
		(preview === "failed" || (preview !== null && "message" in preview));
	useLayoutEffect(() => {
		if (isFile && preview !== null) onPreviewResult(artifact.id, unavailable);
	}, [isFile, preview, artifact.id, unavailable, onPreviewResult]);
	const externalUrl = externalUrlOf(artifact.source);
	const canSingleFileBridge =
		isFile &&
		canAccept &&
		review !== "final" &&
		latestCount === 1 &&
		artifact.id === latest.id &&
		!draft.excluded.has(artifact.lineageKey);
	const [finalizeError, setFinalizeError] = useState<{
		readonly artifactId: ArtifactId;
		readonly error: ClientError;
	} | null>(null);
	const visibleFinalizeError =
		finalizeError?.artifactId === artifact.id
			? errorText(finalizeError.error)
			: null;
	const outcome = useRef<HTMLSpanElement>(null);
	const previous = useRef({ id: artifact.id, final });
	useLayoutEffect(() => {
		if (
			final &&
			!previous.current.final &&
			previous.current.id === artifact.id &&
			(document.activeElement === document.body ||
				document.activeElement === dialog.current)
		) {
			outcome.current?.focus({ preventScroll: true });
		}
		previous.current = { id: artifact.id, final };
	}, [artifact.id, final]);

	return (
		<ProofSheet
			modal={modal}
			className="artifact-proof"
			label={t(
				`文件预览 · ${artifact.name} v${artifact.version}`,
				`File preview · ${artifact.name} v${artifact.version}`,
			)}
			onClose={onClose}
			dialogRef={dialog}
			closeRef={close}
		>
			<div className="proof-head">
				{onReturnToColophon && (
					<button
						type="button"
						className="link-button proof-back"
						onClick={onReturnToColophon}
					>
						{t("返回印本", "Back to edition")}
					</button>
				)}
				{versions.length > 1 ? (
					<VersionsIcon />
				) : (
					<ArtifactKindIcon source={artifact.source} />
				)}
				<strong title={artifact.name}>{artifact.name}</strong>
				{versions.length === 1 ? (
					<span className="artifact-version">v{artifact.version}</span>
				) : (
					<span className="proof-version">
						<span aria-hidden="true">v{artifact.version}</span>
						<ChevronIcon />
						<select
							aria-label={t("选择文件版本", "Choose file version")}
							value={artifact.id}
							onChange={(event) => {
								const next = versions.find(
									(item) => item.id === event.currentTarget.value,
								);
								if (next) onSelect(next);
							}}
						>
							{versions.map((item) => (
								<option key={item.id} value={item.id}>
									v{item.version} ·{" "}
									{memberDisplayName(memberById, item.createdBy)} ·{" "}
									{proofDate(item.publishedAt)}
									{accepted?.artifactId === item.id
										? t(" · 终稿", " · Final")
										: ""}
								</option>
							))}
						</select>
					</span>
				)}
				{latest.id !== artifact.id && current?.id !== latest.id && (
					<button
						type="button"
						className="link-button proof-latest"
						aria-label={t(
							`查看最新版 v${latest.version}`,
							`View latest version v${latest.version}`,
						)}
						onClick={() => {
							close.current?.focus();
							onSelect(latest);
						}}
					>
						{t(`最新 v${latest.version}`, `Latest v${latest.version}`)}
					</button>
				)}
				<button
					type="button"
					ref={close}
					className="icon-button"
					aria-label={t("关闭预览", "Close preview")}
					onClick={onClose}
				>
					<CrossIcon />
				</button>
			</div>
			<section
				key={url}
				className="proof-scroll"
				aria-label={t("文件内容", "File contents")}
				// biome-ignore lint/a11y/noNoninteractiveTabindex: Enable keyboard scrolling in browsers that skip scroll containers.
				tabIndex={0}
			>
				<article className="proof-page">
					<div className="proof-meta">
						<bdi>
							{t(
								`${memberDisplayName(memberById, artifact.createdBy)} 发布`,
								`Published by ${memberDisplayName(memberById, artifact.createdBy)}`,
							)}
						</bdi>
						<time
							dateTime={artifact.publishedAt}
							title={fullTimestamp(artifact.publishedAt)}
						>
							{proofDate(artifact.publishedAt)}
						</time>
					</div>
					{artifact.summary && (
						<p className="proof-summary">{artifact.summary}</p>
					)}
					{artifact.source.kind === "file" ? (
						<PreviewBody {...proof} />
					) : (
						<DeliverableProofBody source={artifact.source} />
					)}
					<div className="proof-foot">
						<span>
							v{artifact.version} ·{" "}
							{artifact.source.kind === "file"
								? formatBytes(artifact.source.bytes)
								: deliverableKindLabel(artifact.source.kind)}
						</span>
						{final && <span className="proof-stamp">{t("终稿", "Final")}</span>}
					</div>
				</article>
			</section>
			<div
				className={
					isFile && onOpenColophon
						? "proof-actions proof-choices"
						: "proof-actions"
				}
			>
				{current && (
					<CurrentFinal
						artifact={current}
						latest={current.id === latest.id}
						onPreview={(item) => {
							close.current?.focus();
							onSelect(item);
						}}
					/>
				)}
				{artifact.source.kind === "file" ? (
					<>
						<Download
							deliveryId={deliveryId}
							artifact={artifact}
							compact={false}
						/>
						{onOpenColophon && (
							<button
								type="button"
								className="button proof-open"
								onClick={onOpenColophon}
							>
								<VersionsIcon />
								{t("打开交付印本", "Open delivery edition")}
							</button>
						)}
						{final ? (
							<span
								role="status"
								tabIndex={-1}
								ref={outcome}
								title={fullTimestamp(accepted.acceptedAt)}
							>
								{memberDisplayName(memberById, accepted.acceptedBy)}{" "}
								{t(
									`已采纳 v${artifact.version}`,
									`approved v${artifact.version}`,
								)}
							</span>
						) : (
							canAccept && (
								<Accept
									key={`accept:${artifact.id}`}
									latest={latest}
									fileOnly={canSingleFileBridge}
									onSavingChange={onSavingChange}
									loading={preview === null || saving}
									unavailable={unavailable}
									state={state}
									deliveryId={deliveryId}
									artifact={artifact}
								/>
							)
						)}
						{visibleFinalizeError !== null && (
							<span className="form-error" role="alert">
								{visibleFinalizeError}
							</span>
						)}
						{canSingleFileBridge && (
							<SingleFileFinalizeButton
								key={`finalize:${artifact.id}`}
								deliveryId={deliveryId}
								deliveryTitle={deliveryTitle ?? artifact.name}
								artifact={artifact}
								state={state}
								alreadyAccepted={final}
								primary={final}
								onError={(error) =>
									setFinalizeError(
										error === null ? null : { artifactId: artifact.id, error },
									)
								}
								disabled={saving || preview === null || unavailable}
								summary={defaultEditionSummary(
									draftSummary(state, draft.summary),
								)}
								onSavingChange={onSavingChange}
								onFinalized={onFinalized}
							/>
						)}
					</>
				) : (
					<>
						{externalUrl !== undefined && (
							<ExternalOpen
								url={externalUrl}
								name={artifact.name}
								compact={false}
							/>
						)}
						{onOpenColophon && (
							<button
								type="button"
								className={
									canAccept && review !== "final"
										? "button button-primary"
										: "button"
								}
								onClick={onOpenColophon}
							>
								<VersionsIcon />
								{t("打开交付印本", "Open delivery edition")}
							</button>
						)}
					</>
				)}
			</div>
		</ProofSheet>
	);
}
