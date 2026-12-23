import type { Member } from "@pupa/contract/events.ts";
import type { ArtifactId, EditionId, MemberId } from "@pupa/contract/ids.ts";
import {
	editionContributors,
	latestArtifactSeq,
	latestArtifacts,
	latestEdition,
	type MemberContributionCount,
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
import { Avatar } from "../../Avatar.tsx";
import { api, type ClientError, errorText } from "../../api.ts";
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
	ArtifactKindIcon,
	DeliverableKindBadge,
	ExternalOpen,
} from "./ArtifactPanel.tsx";
import {
	type ConfirmFinalizeSnapshot,
	FinalizeEditionDialog,
	ProofSheet,
	ReopenDeliveryDialog,
} from "./ColophonDialogs.tsx";
import {
	artifactMetaLine,
	artifactSecondaryExcerpt,
	defaultEditionSummary,
	editionCaption,
	externalUrlOf,
} from "./deliverables.ts";
import "./artifact-proof.css";

export interface ColophonDraft {
	readonly summary: string | null;
	readonly excludedIds: ReadonlySet<ArtifactId>;
}

export const emptyColophonDraft: ColophonDraft = {
	summary: null,
	excludedIds: new Set(),
};

interface DeliveryColophonProps {
	readonly delivery: Delivery;
	readonly state: RoomState;
	readonly memberById: ReadonlyMap<MemberId, Member>;
	readonly canAccept: boolean;
	readonly editionId?: EditionId;
	readonly draft: ColophonDraft;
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

const unknownMember = {
	kind: "human" as const,
	userId: undefined,
	get displayName() {
		return t("未知成员", "Unknown member");
	},
};

function ContribChip({
	member,
	count,
	unit,
}: {
	readonly member: Member | typeof unknownMember;
	readonly count?: number;
	readonly unit?: (count: number) => string;
}) {
	return (
		<>
			<Avatar member={member} size="sm" />
			<span className="colophon-contrib-name">{member.displayName}</span>
			{member.kind === "agent" && <span className="badge">Agent</span>}
			{count !== undefined && unit !== undefined && (
				<span className="colophon-contrib-count">
					{count} {unit(count)}
				</span>
			)}
		</>
	);
}

function ContributorRow({
	label,
	memberId,
	items,
	unit,
	memberById,
	renderDiscussion,
}: {
	readonly label: string;
	readonly memberId?: MemberId | null;
	readonly items?: readonly MemberContributionCount[];
	readonly unit?: (count: number) => string;
	readonly memberById: ReadonlyMap<MemberId, Member>;
	readonly renderDiscussion?: (id: MemberId, chip: ReactNode) => ReactNode;
}) {
	if (items !== undefined) {
		if (items.length === 0) return null;
		return (
			<div className="colophon-contrib-row">
				<dt>{label}</dt>
				<dd>
					<ul className="colophon-contrib-list">
						{items.map(({ memberId: id, count }) => {
							const chip = (
								<ContribChip
									key={id}
									member={memberById.get(id) ?? unknownMember}
									count={count}
									unit={unit}
								/>
							);
							return renderDiscussion ? (
								<li key={id}>{renderDiscussion(id, chip)}</li>
							) : (
								<li key={id} className="colophon-contrib-chip">
									{chip}
								</li>
							);
						})}
					</ul>
				</dd>
			</div>
		);
	}
	const member =
		memberId !== undefined && memberId !== null
			? memberById.get(memberId)
			: undefined;
	if (member === undefined) return null;
	return (
		<div className="colophon-contrib-row">
			<dt>{label}</dt>
			<dd>
				<span className="colophon-contrib-chip">
					<ContribChip member={member} />
				</span>
			</dd>
		</div>
	);
}

function ManifestItem({
	artifact,
	memberById,
	selectable,
	included,
	onToggle,
	onOpen,
}: {
	readonly artifact: RoomArtifactRecord;
	readonly memberById: ReadonlyMap<MemberId, Member>;
	readonly selectable: boolean;
	readonly included: boolean;
	readonly onToggle?: (id: ArtifactId) => void;
	readonly onOpen: (artifact: RoomArtifactRecord) => void;
}) {
	const externalUrl = externalUrlOf(artifact.source);
	const excerpt = artifactSecondaryExcerpt(artifact.source, artifact.summary);
	return (
		<li
			className="colophon-manifest-item"
			data-excluded={selectable && !included ? "true" : undefined}
		>
			{selectable && onToggle !== undefined && (
				<label className="colophon-check">
					<input
						type="checkbox"
						checked={included}
						aria-label={t(`包含 ${artifact.name}`, `Include ${artifact.name}`)}
						onChange={() => onToggle(artifact.id)}
					/>
				</label>
			)}
			<button
				type="button"
				className="colophon-item-link"
				title={artifact.name}
				aria-label={t(
					`查看 ${artifact.name} v${artifact.version}`,
					`View ${artifact.name} v${artifact.version}`,
				)}
				onClick={() => onOpen(artifact)}
			>
				<ArtifactKindIcon source={artifact.source} />
				<span className="colophon-item-body">
					<span className="colophon-item-head">
						<strong>{artifact.name}</strong>
						<DeliverableKindBadge source={artifact.source} />
						<span className="artifact-version">v{artifact.version}</span>
					</span>
					<span className="colophon-item-meta">
						<span>{memberDisplayName(memberById, artifact.createdBy)}</span>
						<span>{artifactMetaLine(artifact.source)}</span>
					</span>
					{excerpt !== undefined && (
						<span className="colophon-item-excerpt">{excerpt}</span>
					)}
				</span>
			</button>
			{externalUrl !== undefined && (
				<ExternalOpen url={externalUrl} name={artifact.name} />
			)}
		</li>
	);
}

export function DeliveryColophon({
	delivery,
	state,
	memberById,
	canAccept,
	editionId,
	draft,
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
	const effectiveSummary =
		draft.summary ?? defaultEditionSummary(state.context.focus);
	const { excludedIds } = draft;
	const [busyAction, setBusyAction] = useState<
		"finalize" | "review" | "reopen" | null
	>(null);
	const [error, setError] = useState<ClientError | "limit" | null>(null);
	const [confirmFinalize, setConfirmFinalize] =
		useState<ConfirmFinalizeSnapshot | null>(null);
	const [reopenOpen, setReopenOpen] = useState(false);
	const [reopenReason, setReopenReason] = useState("");
	const [reopenError, setReopenError] = useState<ClientError | null>(null);
	const editionLabel = t("交付印本", "Delivery edition");
	const draftLabel = `${editionLabel} · ${delivery.title}`;
	const focusOutcomeNext = useRef(false);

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
								"已定稿，正在同步印本，可先关闭。",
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
		(item) => !excludedIds.has(item.id),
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
		setError(null);
		onSelectEdition(next);
	}

	function toggleIncluded(id: ArtifactId) {
		onDraftChange((prev) => {
			const next = new Set(prev.excludedIds);
			if (next.has(id)) {
				next.delete(id);
			} else {
				next.add(id);
			}
			return { ...prev, excludedIds: next };
		});
	}

	async function submitFinalize(snapshot: ConfirmFinalizeSnapshot) {
		if (busyAction !== null) return;
		setError(null);
		setBusyAction("finalize");
		const result = await api.finalizeEdition(delivery.id, {
			summary: snapshot.summary,
			artifactIds: snapshot.artifactIds,
			expectedEditionNumber: snapshot.expectedEditionNumber,
			expectedLatestArtifactSeq: snapshot.expectedLatestArtifactSeq,
		});
		setBusyAction(null);
		if (!result.ok) {
			setError(result.error);
			return;
		}
		onDraftChange(emptyColophonDraft);
		focusOutcomeNext.current = true;
		onSelectEdition(result.value.edition.id);
	}

	function startFinalize() {
		setError(null);
		if (selectedDraftArtifacts.length > 64) {
			setError("limit");
			return;
		}
		const snapshot: ConfirmFinalizeSnapshot = {
			expectedEditionNumber: currentLatestEdition?.number ?? 0,
			expectedLatestArtifactSeq: latestArtifactSeq(state),
			artifactIds: selectedDraftArtifacts.map((item) => item.id),
			summary: defaultEditionSummary(effectiveSummary),
			...(currentLatestEdition === undefined
				? {}
				: { previousEditionNumber: currentLatestEdition.number }),
		};
		if (
			snapshot.artifactIds.length === 0 ||
			currentLatestEdition !== undefined
		) {
			setConfirmFinalize(snapshot);
		} else {
			void submitFinalize(snapshot);
		}
	}

	async function submitReviewRequest() {
		if (busyAction !== null) return;
		setError(null);
		setBusyAction("review");
		const trimmed = defaultEditionSummary(effectiveSummary);
		const result = await api.requestReview(
			delivery.id,
			trimmed === "" ? {} : { summary: trimmed },
		);
		setBusyAction(null);
		if (!result.ok) setError(result.error);
	}

	async function submitReopen() {
		if (busyAction !== null || selectedEdition === undefined) return;
		setError(null);
		setReopenError(null);
		setBusyAction("reopen");
		const trimmed = reopenReason.trim();
		const result = await api.reopenDelivery(delivery.id, {
			fromEditionId: selectedEdition.id,
			...(trimmed === "" ? {} : { reason: trimmed }),
		});
		setBusyAction(null);
		if (!result.ok) {
			setReopenError(result.error);
			return;
		}
		setReopenOpen(false);
		setReopenReason("");
		setReopenError(null);
		onSelectEdition(undefined);
	}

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
		? editions.length === 0
			? t("草稿", "Draft")
			: t("当前草稿", "Current draft")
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
										`当前草稿（第 ${nextEditionNumber} 版）`,
										`Current draft (Edition ${nextEditionNumber})`,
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
									<span className="proof-stamp">{t("定稿", "Signed off")}</span>
								</>
							) : (
								<span className="colophon-draft-status" data-review={review}>
									<span aria-hidden="true" className="review-dot" />
									{reviewLabels[review]}
								</span>
							)}
						</div>
					</div>

					{(showSummaryInput || readonlySummary !== "") && (
						<section
							className="colophon-section"
							aria-label={showSummaryInput ? undefined : summaryLabel}
						>
							<h2 className="colophon-heading">{summaryLabel}</h2>
							{showSummaryInput ? (
								<label className="field">
									<span className="sr-only">{summaryLabel}</span>
									<input
										type="text"
										className="input"
										maxLength={400}
										value={effectiveSummary}
										disabled={busyAction !== null}
										placeholder={t("一句交付摘要（可选）", "Optional summary")}
										aria-label={summaryLabel}
										onChange={(event) => {
											const summary = event.target.value;
											onDraftChange((prev) => ({ ...prev, summary }));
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
										included={!excludedIds.has(artifact.id)}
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
				{error !== null && (
					<span className="form-error" role="alert">
						{error === "limit"
							? t(
									"单版最多纳入 64 项交付物，请取消部分勾选。",
									"An edition can include up to 64 deliverables. Deselect some items.",
								)
							: errorText(error)}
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
								{t("查看当前草稿", "View current draft")}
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
									disabled={busyAction !== null}
									onClick={() => {
										setError(null);
										setReopenOpen(true);
									}}
								>
									<PencilIcon />
									{t("发起修订", "Start a revision")}
								</button>
							)}
					</>
				) : canAccept ? (
					<>
						{review === "final" && latestLink}
						{review === "working" && (
							<button
								type="button"
								className="button"
								disabled={busyAction !== null}
								onClick={() => void submitReviewRequest()}
							>
								{busyAction === "review" ? <Spinner /> : <ProofreadIcon />}
								{busyAction === "review"
									? t("提交中…", "Submitting…")
									: t("提交确认", "Submit for review")}
							</button>
						)}
						<button
							type="button"
							className="button button-primary"
							disabled={busyAction !== null}
							onClick={startFinalize}
						>
							{busyAction === "finalize" ? <Spinner /> : <ApproveIcon />}
							{busyAction === "finalize"
								? t("定稿中…", "Signing off…")
								: t("定稿盖章", "Sign off")}
						</button>
					</>
				) : (
					<span role="status">
						{t("仅房间成员可定稿", "Only members can sign off")}
					</span>
				)}
			</div>

			{confirmFinalize !== null && (
				<FinalizeEditionDialog
					deliveryTitle={delivery.title}
					snapshot={confirmFinalize}
					busy={busyAction !== null}
					onClose={() => setConfirmFinalize(null)}
					onConfirm={(snapshot) => {
						setConfirmFinalize(null);
						void submitFinalize(snapshot);
					}}
				/>
			)}

			{reopenOpen && selectedEdition !== undefined && (
				<ReopenDeliveryDialog
					editionNumber={selectedEdition.number}
					reason={reopenReason}
					error={reopenError === null ? null : errorText(reopenError)}
					busy={busyAction !== null}
					reopening={busyAction === "reopen"}
					onReasonChange={setReopenReason}
					onClose={() => {
						setReopenOpen(false);
						setReopenError(null);
					}}
					onConfirm={() => {
						void submitReopen();
					}}
				/>
			)}
		</ProofSheet>
	);
}
