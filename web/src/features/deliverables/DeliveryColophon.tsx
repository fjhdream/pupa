import type { Member } from "@pupa/contract/events.ts";
import type { EditionId, MemberId } from "@pupa/contract/ids.ts";
import {
	editionContributors,
	latestArtifactSeq,
	latestArtifacts,
	latestEdition,
	orderedEditions,
	type RoomArtifactRecord,
	type RoomState,
} from "@pupa/contract/room.ts";
import type { Delivery } from "@pupa/contract/web-api.ts";
import {
	type Dispatch,
	type ReactNode,
	type SetStateAction,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { errorText } from "../../api.ts";
import { fullTimestamp, proofDate } from "../../format.ts";
import { t } from "../../i18n.ts";
import {
	ApproveIcon,
	ChevronIcon,
	CrossIcon,
	DraftIcon,
	PencilIcon,
	ProofreadIcon,
	Spinner,
	VersionsIcon,
} from "../../icons.tsx";
import { memberDisplayName } from "../../labels.ts";
import { reviewLabels, reviewOf } from "../../review.ts";
import {
	FinalizeEditionDialog,
	ProofSheet,
	ReopenDeliveryDialog,
} from "./ColophonDialogs.tsx";
import { ContributorRow, ManifestItem } from "./ColophonRows.tsx";
import {
	defaultEditionSummary,
	draftSummary,
	editionCaption,
} from "./deliverables.ts";
import { type EditionSubmission, failureOf } from "./edition-submission.ts";
import { signOffSnapshot, useSignOff } from "./sign-off.ts";
import "./artifact-proof.css";

export interface ColophonDraft {
	readonly summary: string | null;
	readonly excluded: ReadonlyMap<RoomArtifactRecord["lineageKey"], number>;
}

export const emptyColophonDraft: ColophonDraft = {
	summary: null,
	excluded: new Map(),
};

interface DeliveryColophonProps {
	readonly delivery: Delivery;
	readonly state: RoomState;
	readonly memberById: ReadonlyMap<MemberId, Member>;
	readonly canAccept: boolean;
	readonly editionId?: EditionId;
	readonly draft: ColophonDraft;
	readonly justFinalized: boolean;
	readonly onFinalized: (id: EditionId) => void;
	readonly submission: EditionSubmission;
	readonly onDraftChange: Dispatch<SetStateAction<ColophonDraft>>;
	readonly onSelectEdition: (editionId?: EditionId) => void;
	readonly onOpenArtifact: (artifact: RoomArtifactRecord) => void;
	readonly renderDiscussion: (
		memberId: MemberId,
		chip: ReactNode,
		upToSeq: number,
	) => ReactNode;
	readonly onClose: () => void;
	readonly modal: boolean;
}

export function DeliveryColophon({
	delivery,
	state,
	memberById,
	canAccept,
	editionId,
	draft,
	justFinalized,
	onFinalized,
	submission,
	onDraftChange,
	onSelectEdition,
	onOpenArtifact,
	renderDiscussion,
	onClose,
	modal,
}: DeliveryColophonProps) {
	const closeRef = useRef<HTMLButtonElement>(null);
	const outcomeRef = useRef<HTMLSpanElement>(null);

	const editions = orderedEditions(state);
	const editionsDesc = [...editions].reverse();
	const currentLatestEdition = latestEdition(state);
	const review = reviewOf(state);
	const hasLiveDraft = review !== "final" || editions.length === 0;
	const selectedEdition =
		editionId !== undefined ? state.editions.get(editionId) : undefined;
	const waiting = editionId !== undefined && selectedEdition === undefined;
	const nextEditionNumber = (currentLatestEdition?.number ?? 0) + 1;

	const latest = latestArtifacts(state);
	const effectiveSummary = draftSummary(state, draft.summary);
	const { excluded } = draft;
	const request =
		state.deliveryReview.kind === "review" ? state.deliveryReview : undefined;
	const latestSeq = latestArtifactSeq(state);
	const [openedSeq] = useState(latestSeq);
	const changed =
		latestSeq !== openedSeq ||
		latest.some(
			(item) =>
				excluded.has(item.lineageKey) &&
				excluded.get(item.lineageKey) !== item.version,
		);
	const [played, setPlayed] = useState<EditionId>();
	const animate =
		justFinalized &&
		selectedEdition !== undefined &&
		played !== selectedEdition.id;
	useLayoutEffect(() => {
		if (!animate) return;
		if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
			setPlayed(editionId);
			return;
		}
		const timeout = window.setTimeout(() => setPlayed(editionId), 300);
		return () => window.clearTimeout(timeout);
	}, [animate, editionId]);
	const focusOutcomeNext = useRef(false);
	const summary = defaultEditionSummary(effectiveSummary);
	const { step, setStep, start, submit, leave } = useSignOff({
		state,
		summary,
		allowed: canAccept && selectedEdition === undefined,
		submission,
		onFinalized: (id) => {
			focusOutcomeNext.current =
				document.activeElement === document.body ||
				!!document.activeElement?.closest(".artifact-proof");
			onFinalized(id);
		},
	});
	const action = submission.pending?.kind;
	const busy = action !== undefined;
	const failure = failureOf(submission.state, "edition");
	if (
		step.kind === "reopen" &&
		!busy &&
		(!canAccept ||
			review !== "final" ||
			selectedEdition?.id !== currentLatestEdition?.id)
	) {
		setStep({ kind: "changed" });
	}
	const [reopenReason, setReopenReason] = useState("");
	const editionLabel = t("交付印本", "Delivery edition");
	const draftLabel = `${editionLabel} · ${delivery.title}`;

	useLayoutEffect(() => {
		if (waiting) {
			closeRef.current?.focus({ preventScroll: true });
			focusOutcomeNext.current = true;
		}
	}, [waiting]);

	useLayoutEffect(() => {
		if (
			focusOutcomeNext.current &&
			selectedEdition !== undefined &&
			selectedEdition.id === currentLatestEdition?.id &&
			review === "final"
		) {
			focusOutcomeNext.current = false;
			outcomeRef.current?.focus({ preventScroll: true });
		}
	}, [selectedEdition, currentLatestEdition, review]);

	if (waiting) {
		return (
			<ProofSheet
				modal={modal}
				className="artifact-proof colophon-sheet"
				label={draftLabel}
				onClose={onClose}
				closeRef={closeRef}
			>
				<div className="proof-head">
					<VersionsIcon />
					<strong>{editionLabel}</strong>
					<span className="artifact-version">{t("同步中", "Syncing")}</span>
					<button
						type="button"
						ref={closeRef}
						className="icon-button"
						aria-label={t("关闭印本", "Close edition")}
						onClick={onClose}
						onBlur={() => {
							focusOutcomeNext.current = false;
						}}
					>
						<CrossIcon />
					</button>
				</div>
				<div className="proof-scroll">
					<div className="proof-page">
						<p role="status" className="proof-notice">
							{t(
								"已定稿，同步中，可先关闭。",
								"Signed off · Safe to close during sync",
							)}
						</p>
					</div>
				</div>
			</ProofSheet>
		);
	}

	const viewingDraft = selectedEdition === undefined;
	const showDraftOption = hasLiveDraft || viewingDraft;
	const selectedDraftArtifacts = latest.filter(
		(item) => !excluded.has(item.lineageKey),
	);
	const displayedArtifacts = viewingDraft
		? latest
		: selectedEdition.artifactIds.flatMap((id) => {
				const found = state.artifacts.get(id);
				return found === undefined ? [] : [found];
			});

	const contributors = editionContributors(
		state,
		selectedEdition?.seq,
		delivery.ownerId,
	);
	const hasAnyContribution =
		contributors.ownerId !== null ||
		contributors.discussedBy.length > 0 ||
		contributors.authoredBy.length > 0 ||
		contributors.agentRunBy.length > 0 ||
		contributors.finalizedBy !== null;

	const basedOnEdition =
		selectedEdition?.basedOnEditionId !== null &&
		selectedEdition?.basedOnEditionId !== undefined
			? state.editions.get(selectedEdition.basedOnEditionId)
			: undefined;

	function selectView(next?: EditionId) {
		setStep({ kind: "idle" });
		onSelectEdition(next);
	}

	function toggleIncluded(artifact: RoomArtifactRecord) {
		onDraftChange((prev) => {
			const next = new Map(prev.excluded);
			if (!next.delete(artifact.lineageKey)) {
				next.set(artifact.lineageKey, artifact.version);
			}
			return { ...prev, excluded: next };
		});
	}

	function startFinalize() {
		if (selectedDraftArtifacts.length > 64) {
			submission.clear();
			setStep({ kind: "limit" });
			return;
		}
		const ids = selectedDraftArtifacts.map((item) => item.id);
		start(signOffSnapshot(state, ids, summary), changed || ids.length === 0);
	}

	function submitReviewRequest() {
		setStep({ kind: "idle" });
		void submission.requestReview(summary);
	}

	async function submitReopen(from: EditionId) {
		const result = await submission.reopen(from, reopenReason.trim());
		if (!result?.ok) return;
		leave("reopen");
		setReopenReason("");
		onSelectEdition(undefined);
	}

	const notice =
		step.kind === "changed"
			? t("内容已变更，请重新核对。", "Edition changed. Review it again.")
			: step.kind === "limit"
				? t(
						"每版最多 64 项，请减少勾选。",
						"Up to 64 per edition. Deselect some.",
					)
				: failure !== null && step.kind !== "reopen"
					? errorText(failure.error)
					: null;
	const latestLink = currentLatestEdition && (
		<button
			type="button"
			className="link-button proof-current"
			onClick={() => selectView(currentLatestEdition.id)}
		>
			{t(
				`查看第 ${currentLatestEdition.number} 版`,
				`View Edition ${currentLatestEdition.number}`,
			)}
		</button>
	);
	const totalViews = editions.length + (showDraftOption ? 1 : 0);
	const currentVersionShort = viewingDraft
		? t("草稿", "Draft")
		: t(`第 ${selectedEdition.number} 版`, `Edition ${selectedEdition.number}`);
	const panelLabel = viewingDraft
		? draftLabel
		: `${editionLabel} · ${currentVersionShort} · ${delivery.title}`;
	const summaryLabel = t("交付摘要", "Delivery summary");
	const showSummaryInput = viewingDraft && canAccept;
	const readonlySummary = viewingDraft
		? effectiveSummary
		: selectedEdition.summary;

	return (
		<ProofSheet
			modal={modal}
			className="artifact-proof colophon-sheet"
			label={panelLabel}
			onClose={onClose}
			closeRef={closeRef}
		>
			<div className="proof-head">
				{viewingDraft ? <DraftIcon /> : <VersionsIcon />}
				<strong>{editionLabel}</strong>
				{totalViews <= 1 ? (
					<span className="artifact-version">{currentVersionShort}</span>
				) : (
					<span className="proof-version">
						<span aria-hidden="true">{currentVersionShort}</span>
						<ChevronIcon />
						<select
							aria-label={t("选择定稿版次", "Choose signed edition")}
							value={selectedEdition?.id ?? ""}
							onChange={(event) => {
								const nextVal = event.currentTarget.value;
								selectView(nextVal === "" ? undefined : (nextVal as EditionId));
							}}
						>
							{showDraftOption && (
								<option value="">
									{t(
										`草稿（第 ${nextEditionNumber} 版）`,
										`Draft (Edition ${nextEditionNumber})`,
									)}
								</option>
							)}
							{editionsDesc.map((edition) => (
								<option key={edition.id} value={edition.id}>
									{t(`第 ${edition.number} 版`, `Edition ${edition.number}`)} ·{" "}
									{memberDisplayName(memberById, edition.finalizedBy)} ·{" "}
									{proofDate(edition.finalizedAt)}
								</option>
							))}
						</select>
					</span>
				)}
				<button
					type="button"
					ref={closeRef}
					className="icon-button"
					aria-label={t("关闭印本", "Close edition")}
					onClick={onClose}
				>
					<CrossIcon />
				</button>
			</div>

			<section
				className="proof-scroll"
				aria-label={t("印本内容", "Edition contents")}
				// biome-ignore lint/a11y/noNoninteractiveTabindex: Enable keyboard scrolling in browsers that skip scroll containers.
				tabIndex={0}
			>
				<article className="proof-page colophon-page">
					<div className="proof-meta colophon-meta">
						<bdi>{delivery.title}</bdi>
						<div className="colophon-meta-end">
							{selectedEdition !== undefined ? (
								<>
									<time
										dateTime={selectedEdition.finalizedAt}
										title={fullTimestamp(selectedEdition.finalizedAt)}
									>
										{proofDate(selectedEdition.finalizedAt)}
									</time>
									<span
										className="proof-stamp"
										data-just-finalized={animate ? "true" : undefined}
										onAnimationEnd={() => setPlayed(selectedEdition.id)}
									>
										{t("定稿", "Signed off")}
									</span>
								</>
							) : (
								<span className="colophon-draft-status" data-review={review}>
									<span aria-hidden="true" className="review-dot" />
									{reviewLabels[review]}
								</span>
							)}
						</div>
					</div>

					{(showSummaryInput ||
						readonlySummary !== "" ||
						(viewingDraft && request?.requestedBy)) && (
						<section
							className="colophon-section"
							aria-label={showSummaryInput ? undefined : summaryLabel}
						>
							<h2 className="colophon-heading">{summaryLabel}</h2>
							{viewingDraft && request?.requestedBy && (
								<span>
									{memberDisplayName(memberById, request.requestedBy)}{" "}
									{t("已提交确认", "submitted for review")}
									{request.summary !== undefined &&
										request.summary !== effectiveSummary &&
										` · ${request.summary}`}
								</span>
							)}
							{showSummaryInput ? (
								<label className="field">
									<span className="sr-only">{summaryLabel}</span>
									<input
										type="text"
										className="input"
										maxLength={400}
										value={effectiveSummary}
										disabled={busy}
										placeholder={t("可选", "Optional")}
										aria-label={summaryLabel}
										onChange={(event) => {
											const typed = event.target.value;
											onDraftChange((prev) => ({ ...prev, summary: typed }));
										}}
									/>
								</label>
							) : (
								<p className="colophon-summary-text">{readonlySummary}</p>
							)}
						</section>
					)}

					<section
						className="colophon-section"
						aria-label={t("交付物清单", "Deliverables")}
					>
						<div className="colophon-section-head">
							<h2 className="colophon-heading">
								{t("交付物清单", "Deliverables")}
							</h2>
							{displayedArtifacts.length > 0 && (
								<span className="file-count">
									{viewingDraft
										? selectedDraftArtifacts.length
										: displayedArtifacts.length}
								</span>
							)}
						</div>
						{viewingDraft && changed && (
							<span role="status">
								{t("清单有变，请核对。", "Review changes and exclusions.")}
							</span>
						)}
						{displayedArtifacts.length === 0 ? (
							<p className="colophon-empty">
								{t("无文件直接定稿", "Sign off without files")}
							</p>
						) : (
							<ul
								className="colophon-manifest"
								aria-label={t("印本交付物", "Edition deliverables")}
							>
								{displayedArtifacts.map((artifact) => (
									<ManifestItem
										key={artifact.id}
										artifact={artifact}
										memberById={memberById}
										selectable={viewingDraft && canAccept}
										disabled={busy}
										included={!excluded.has(artifact.lineageKey)}
										onToggle={toggleIncluded}
										onOpen={onOpenArtifact}
									/>
								))}
							</ul>
						)}
					</section>

					{hasAnyContribution && (
						<section
							className="colophon-section"
							aria-label={t("贡献溯源", "Contributions")}
						>
							<h2 className="colophon-heading">
								{t("贡献溯源", "Contributions")}
							</h2>
							<dl className="colophon-contrib">
								<ContributorRow
									label={t("发起", "Started by")}
									memberId={contributors.ownerId}
									memberById={memberById}
								/>
								<ContributorRow
									key={selectedEdition?.id ?? "draft"}
									label={t("讨论", "Discussion")}
									items={contributors.discussedBy}
									unit={(count) =>
										t("条", count === 1 ? "message" : "messages")
									}
									memberById={memberById}
									renderDiscussion={(id, chip) =>
										renderDiscussion(
											id,
											chip,
											selectedEdition?.seq ?? state.lastSeq,
										)
									}
								/>
								<ContributorRow
									label={t("产出", "Created by")}
									items={contributors.authoredBy}
									unit={(count) => t("份", count === 1 ? "item" : "items")}
									memberById={memberById}
								/>
								<ContributorRow
									label={t("协作运行", "Agent runs")}
									items={contributors.agentRunBy}
									unit={(count) => t("次", count === 1 ? "run" : "runs")}
									memberById={memberById}
								/>
								<ContributorRow
									label={t("定稿", "Signed off by")}
									memberId={contributors.finalizedBy}
									memberById={memberById}
								/>
							</dl>
						</section>
					)}

					<div className="proof-foot">
						<span>
							{editionCaption(
								selectedEdition?.number ?? nextEditionNumber,
								viewingDraft,
								selectedEdition?.artifactIds.length ??
									selectedDraftArtifacts.length,
							)}
						</span>
						{basedOnEdition !== undefined && (
							<span>
								{t(
									`基于第 ${basedOnEdition.number} 版`,
									`Based on Edition ${basedOnEdition.number}`,
								)}
							</span>
						)}
					</div>
				</article>
			</section>

			<div className="proof-actions">
				{notice !== null && (
					<span className="form-error" role="alert">
						{notice}
					</span>
				)}
				{selectedEdition !== undefined ? (
					<>
						{hasLiveDraft && (
							<button
								type="button"
								className="link-button proof-current"
								onClick={() => selectView(undefined)}
							>
								{t("查看草稿", "View draft")}
							</button>
						)}
						{!hasLiveDraft &&
							selectedEdition.id !== currentLatestEdition?.id &&
							latestLink}
						<span
							role="status"
							tabIndex={-1}
							ref={outcomeRef}
							title={fullTimestamp(selectedEdition.finalizedAt)}
						>
							{memberDisplayName(memberById, selectedEdition.finalizedBy)}{" "}
							{t(
								`已定稿第 ${selectedEdition.number} 版`,
								`signed off on Edition ${selectedEdition.number}`,
							)}
						</span>
						{selectedEdition.id === currentLatestEdition?.id &&
							review === "final" &&
							canAccept && (
								<button
									type="button"
									className="button"
									disabled={busy}
									onClick={() => {
										submission.clear();
										setStep({ kind: "reopen" });
									}}
								>
									<PencilIcon />
									{t("发起修订", "Start revision")}
								</button>
							)}
					</>
				) : review === "final" && currentLatestEdition ? (
					latestLink
				) : canAccept ? (
					<>
						{review === "working" && (
							<button
								type="button"
								className="button"
								disabled={busy}
								onClick={submitReviewRequest}
							>
								{action === "review" ? <Spinner /> : <ProofreadIcon />}
								{action === "review"
									? t("提交中…", "Submitting…")
									: t("提交确认", "Submit for review")}
							</button>
						)}
						<button
							type="button"
							className="button button-primary"
							disabled={busy}
							onClick={startFinalize}
						>
							{action === "finalize" ? <Spinner /> : <ApproveIcon />}
							{action === "finalize"
								? t("定稿中…", "Signing off…")
								: t("定稿盖章", "Sign off")}
						</button>
					</>
				) : (
					<span role="status">
						{t("仅成员可定稿", "Only members can sign off")}
					</span>
				)}
			</div>

			{step.kind === "confirm" && (
				<FinalizeEditionDialog
					deliveryTitle={delivery.title}
					snapshot={step.snapshot}
					busy={busy}
					onClose={() => leave("confirm")}
					onConfirm={(snapshot) => void submit(snapshot)}
				/>
			)}

			{step.kind === "reopen" && selectedEdition !== undefined && (
				<ReopenDeliveryDialog
					editionNumber={selectedEdition.number}
					reason={reopenReason}
					error={failure === null ? null : errorText(failure.error)}
					busy={busy}
					reopening={action === "reopen"}
					onReasonChange={setReopenReason}
					onClose={() => {
						submission.clear();
						leave("reopen");
					}}
					onConfirm={() => void submitReopen(selectedEdition.id)}
				/>
			)}
		</ProofSheet>
	);
}
