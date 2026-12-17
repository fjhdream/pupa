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
import { api, errorText } from "../../api.ts";
import { fullTimestamp } from "../../format.ts";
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
	externalUrlOf,
	memberDisplayName,
	proofDate,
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
	displayName: "未知成员",
};

function ContribChip({
	member,
	count,
	unit,
}: {
	readonly member: Member | typeof unknownMember;
	readonly count?: number;
	readonly unit?: string;
}) {
	return (
		<>
			<Avatar member={member} size="sm" />
			<span className="colophon-contrib-name">{member.displayName}</span>
			{member.kind === "agent" && <span className="badge">Agent</span>}
			{count !== undefined && unit !== undefined && (
				<span className="colophon-contrib-count">
					{count} {unit}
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
	readonly unit?: string;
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
						aria-label={`包含 ${artifact.name}`}
						onChange={() => onToggle(artifact.id)}
					/>
				</label>
			)}
			<button
				type="button"
				className="colophon-item-link"
				title={artifact.name}
				aria-label={`查看 ${artifact.name} v${artifact.version}`}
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
	const [error, setError] = useState<string | null>(null);
	const [confirmFinalize, setConfirmFinalize] =
		useState<ConfirmFinalizeSnapshot | null>(null);
	const [reopenOpen, setReopenOpen] = useState(false);
	const [reopenReason, setReopenReason] = useState("");
	const [reopenError, setReopenError] = useState<string | null>(null);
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
				label={`交付印本 · ${delivery.title}`}
				onClose={onClose}
				closeRef={closeRef}
			>
				<div className="proof-head">
					<VersionsIcon />
					<strong>交付印本</strong>
					<span className="artifact-version">同步中</span>
					<button
						type="button"
						ref={closeRef}
						className="icon-button"
						aria-label="关闭印本"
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
							已定稿，正在同步印本，可先关闭。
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
			setError(errorText(result.error));
			return;
		}
		onDraftChange(emptyColophonDraft);
		focusOutcomeNext.current = true;
		onSelectEdition(result.value.edition.id);
	}

	function startFinalize() {
		setError(null);
		if (selectedDraftArtifacts.length > 64) {
			setError("单版最多纳入 64 项交付物，请取消部分勾选。");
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
		if (!result.ok) setError(errorText(result.error));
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
			setReopenError(errorText(result.error));
			return;
		}
		setReopenOpen(false);
		setReopenReason("");
		setReopenError(null);
		onSelectEdition(undefined);
	}

	const totalViews = editions.length + (showDraftOption ? 1 : 0);
	const currentVersionShort = viewingDraft
		? editions.length === 0
			? "草稿"
			: "当前草稿"
		: `第 ${selectedEdition.number} 版`;
	const panelLabel = viewingDraft
		? `交付印本 · ${delivery.title}`
		: `交付印本 · 第 ${selectedEdition.number} 版 · ${delivery.title}`;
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
				<strong>交付印本</strong>
				{totalViews <= 1 ? (
					<span className="artifact-version">{currentVersionShort}</span>
				) : (
					<span className="proof-version">
						<span aria-hidden="true">{currentVersionShort}</span>
						<ChevronIcon />
						<select
							aria-label="选择定稿版次"
							value={selectedEdition?.id ?? ""}
							onChange={(event) => {
								const nextVal = event.currentTarget.value;
								selectView(nextVal === "" ? undefined : (nextVal as EditionId));
							}}
						>
							{showDraftOption && (
								<option value="">当前草稿（第 {nextEditionNumber} 版）</option>
							)}
							{editionsDesc.map((edition) => (
								<option key={edition.id} value={edition.id}>
									第 {edition.number} 版 ·{" "}
									{memberDisplayName(memberById, edition.finalizedBy)} ·{" "}
									{proofDate.format(new Date(edition.finalizedAt))}
								</option>
							))}
						</select>
					</span>
				)}
				<button
					type="button"
					ref={closeRef}
					className="icon-button"
					aria-label="关闭印本"
					onClick={onClose}
				>
					<CrossIcon />
				</button>
			</div>

			<section
				className="proof-scroll"
				aria-label="印本内容"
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
										{proofDate.format(new Date(selectedEdition.finalizedAt))}
									</time>
									<span className="proof-stamp">定稿</span>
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
							aria-label={showSummaryInput ? undefined : "交付摘要"}
						>
							<h2 className="colophon-heading">交付摘要</h2>
							{showSummaryInput ? (
								<label className="field">
									<span className="sr-only">交付摘要</span>
									<input
										type="text"
										className="input"
										maxLength={400}
										value={effectiveSummary}
										disabled={busyAction !== null}
										placeholder="一句交付摘要（可选）"
										aria-label="交付摘要"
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

					<section className="colophon-section" aria-label="交付物清单">
						<div className="colophon-section-head">
							<h2 className="colophon-heading">交付物清单</h2>
							{displayedArtifacts.length > 0 && (
								<span className="file-count">
									{viewingDraft
										? selectedDraftArtifacts.length
										: displayedArtifacts.length}
								</span>
							)}
						</div>
						{displayedArtifacts.length === 0 ? (
							<p className="colophon-empty">无文件直接定稿</p>
						) : (
							<ul className="colophon-manifest" aria-label="印本交付物">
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
						<section className="colophon-section" aria-label="贡献溯源">
							<h2 className="colophon-heading">贡献溯源</h2>
							<dl className="colophon-contrib">
								<ContributorRow
									label="发起"
									memberId={contributors.ownerId}
									memberById={memberById}
								/>
								<ContributorRow
									key={selectedEdition?.id ?? "draft"}
									label="讨论"
									items={contributors.discussedBy}
									unit="条"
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
									label="产出"
									items={contributors.authoredBy}
									unit="份"
									memberById={memberById}
								/>
								<ContributorRow
									label="协作运行"
									items={contributors.agentRunBy}
									unit="次"
									memberById={memberById}
								/>
								<ContributorRow
									label="定稿"
									memberId={contributors.finalizedBy}
									memberById={memberById}
								/>
							</dl>
						</section>
					)}

					<div className="proof-foot">
						<span>
							{selectedEdition !== undefined
								? `第 ${selectedEdition.number} 版 · ${selectedEdition.artifactIds.length} 项交付物`
								: `第 ${nextEditionNumber} 版草稿 · ${selectedDraftArtifacts.length} 项交付物`}
						</span>
						{basedOnEdition !== undefined && (
							<span>基于第 {basedOnEdition.number} 版</span>
						)}
					</div>
				</article>
			</section>

			<div className="proof-actions">
				{error !== null && (
					<span className="form-error" role="alert">
						{error}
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
								查看当前草稿
							</button>
						)}
						{!hasLiveDraft &&
							currentLatestEdition !== undefined &&
							selectedEdition.id !== currentLatestEdition.id && (
								<button
									type="button"
									className="link-button proof-current"
									onClick={() => selectView(currentLatestEdition.id)}
								>
									查看第 {currentLatestEdition.number} 版
								</button>
							)}
						<span
							role="status"
							tabIndex={-1}
							ref={outcomeRef}
							title={fullTimestamp(selectedEdition.finalizedAt)}
						>
							{memberDisplayName(memberById, selectedEdition.finalizedBy)}{" "}
							已定稿第 {selectedEdition.number} 版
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
									发起修订
								</button>
							)}
					</>
				) : canAccept ? (
					<>
						{review === "final" && currentLatestEdition !== undefined && (
							<button
								type="button"
								className="link-button proof-current"
								onClick={() => selectView(currentLatestEdition.id)}
							>
								查看第 {currentLatestEdition.number} 版
							</button>
						)}
						{review === "working" && (
							<button
								type="button"
								className="button"
								disabled={busyAction !== null}
								onClick={() => void submitReviewRequest()}
							>
								{busyAction === "review" ? <Spinner /> : <ProofreadIcon />}
								{busyAction === "review" ? "提交中…" : "提交确认"}
							</button>
						)}
						<button
							type="button"
							className="button button-primary"
							disabled={busyAction !== null}
							onClick={startFinalize}
						>
							{busyAction === "finalize" ? <Spinner /> : <ApproveIcon />}
							{busyAction === "finalize" ? "定稿中…" : "定稿盖章"}
						</button>
					</>
				) : (
					<span role="status">仅房间成员可定稿</span>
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
					error={reopenError}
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
