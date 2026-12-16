import type { Member } from "@pupa/contract/events.ts";
import type { ArtifactId, EditionId, MemberId } from "@pupa/contract/ids.ts";
import {
	type DeliveryEditionRecord,
	editionContributors,
	latestArtifacts,
	latestEdition,
	type MemberContributionCount,
	orderedEditions,
	type RoomArtifactRecord,
	type RoomState,
} from "@pupa/contract/room.ts";
import type { Delivery } from "@pupa/contract/web-api.ts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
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
import { ArtifactKindIcon, ExternalOpen } from "./ArtifactPanel.tsx";
import {
	type ConfirmFinalizeSnapshot,
	FinalizeEditionDialog,
	ReopenDeliveryDialog,
} from "./ColophonDialogs.tsx";
import {
	artifactMetaLine,
	artifactSecondaryExcerpt,
	deliverableKindLabel,
	externalUrlOf,
} from "./deliverables.ts";
import "./artifact-proof.css";

interface DeliveryColophonProps {
	readonly delivery: Delivery;
	readonly state: RoomState;
	readonly memberById: ReadonlyMap<MemberId, Member>;
	readonly canAccept: boolean;
	readonly editionId?: EditionId;
	readonly onSelectEdition: (editionId?: EditionId) => void;
	readonly onOpenArtifact: (artifact: RoomArtifactRecord) => void;
	readonly onClose: () => void;
	readonly modal: boolean;
}

const dateFormat = new Intl.DateTimeFormat("zh-CN", {
	dateStyle: "medium",
	timeStyle: "short",
	hourCycle: "h23",
});

function formatMemberName(
	memberById: ReadonlyMap<MemberId, Member>,
	id: MemberId,
): string {
	return memberById.get(id)?.displayName ?? "未知成员";
}

interface ContributorChipsProps {
	readonly label: string;
	readonly items: readonly MemberContributionCount[];
	readonly unit: string;
	readonly memberById: ReadonlyMap<MemberId, Member>;
}

function ContributorRow({
	label,
	items,
	unit,
	memberById,
}: ContributorChipsProps) {
	if (items.length === 0) {
		return null;
	}
	return (
		<div className="colophon-contrib-row">
			<dt>{label}</dt>
			<dd>
				<ul className="colophon-contrib-list">
					{items.map(({ memberId, count }) => {
						const member = memberById.get(memberId);
						const fallback = {
							kind: "human" as const,
							displayName: "未知成员",
						};
						const identity = member ?? fallback;
						return (
							<li key={memberId} className="colophon-contrib-chip">
								<Avatar member={identity} size="sm" />
								<span className="colophon-contrib-name">
									{identity.displayName}
								</span>
								{member?.kind === "agent" && (
									<span className="badge">Agent</span>
								)}
								<span className="colophon-contrib-count">
									{count} {unit}
								</span>
							</li>
						);
					})}
				</ul>
			</dd>
		</div>
	);
}

interface SingleMemberRowProps {
	readonly label: string;
	readonly memberId: MemberId | null;
	readonly memberById: ReadonlyMap<MemberId, Member>;
}

function SingleContributorRow({
	label,
	memberId,
	memberById,
}: SingleMemberRowProps) {
	if (memberId === null) {
		return null;
	}
	const member = memberById.get(memberId);
	if (member === undefined) {
		return null;
	}
	return (
		<div className="colophon-contrib-row">
			<dt>{label}</dt>
			<dd>
				<span className="colophon-contrib-chip">
					<Avatar member={member} size="sm" />
					<span className="colophon-contrib-name">{member.displayName}</span>
					{member.kind === "agent" && <span className="badge">Agent</span>}
				</span>
			</dd>
		</div>
	);
}

interface ManifestItemProps {
	readonly artifact: RoomArtifactRecord;
	readonly memberById: ReadonlyMap<MemberId, Member>;
	readonly selectable: boolean;
	readonly included: boolean;
	readonly onToggle?: (id: ArtifactId) => void;
	readonly onOpen: (artifact: RoomArtifactRecord) => void;
}

function ManifestItem({
	artifact,
	memberById,
	selectable,
	included,
	onToggle,
	onOpen,
}: ManifestItemProps) {
	const externalUrl = externalUrlOf(artifact.source);
	const excerpt = artifactSecondaryExcerpt(artifact.source, artifact.summary);
	const metaText = artifactMetaLine(artifact.source);
	const authorName = formatMemberName(memberById, artifact.createdBy);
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
						<span
							className={
								artifact.source.kind === "check" &&
								artifact.source.status === "failed"
									? "badge badge-kind badge-kind-failed"
									: "badge badge-kind"
							}
						>
							{deliverableKindLabel(artifact.source.kind)}
						</span>
						<span className="artifact-version">v{artifact.version}</span>
					</span>
					<span className="colophon-item-meta">
						<span>{authorName}</span>
						<span>{metaText}</span>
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
	onSelectEdition,
	onOpenArtifact,
	onClose,
	modal,
}: DeliveryColophonProps) {
	const dialogRef = useRef<HTMLDialogElement>(null);
	const closeRef = useRef<HTMLButtonElement>(null);
	const outcomeRef = useRef<HTMLSpanElement>(null);

	useLayoutEffect(() => {
		const opener = document.activeElement;
		const element = modal ? dialogRef.current : null;
		if (element !== null) {
			element.showModal();
		} else {
			closeRef.current?.focus({ preventScroll: true });
		}
		return () => {
			element?.close();
			if (opener instanceof HTMLElement && opener.isConnected) {
				opener.focus({ preventScroll: true });
			}
		};
	}, [modal]);

	useEffect(() => {
		if (modal) {
			return;
		}
		function handleEscape(event: KeyboardEvent) {
			if (
				event.key !== "Escape" ||
				event.defaultPrevented ||
				event.isComposing ||
				event.keyCode === 229 ||
				document.querySelector(
					'dialog[open], :popover-open, .member-rail, .app[data-nav="open"]',
				) !== null
			) {
				return;
			}
			event.preventDefault();
			onClose();
		}
		document.addEventListener("keydown", handleEscape);
		return () => document.removeEventListener("keydown", handleEscape);
	}, [modal, onClose]);

	const editions = orderedEditions(state);
	const editionsDesc = [...editions].reverse();
	const currentLatestEdition = latestEdition(state);
	const review = reviewOf(state);
	const hasLiveDraft = review !== "final" || editions.length === 0;
	const selectedEdition: DeliveryEditionRecord | undefined =
		editionId !== undefined ? state.editions.get(editionId) : undefined;
	const viewingDraft = selectedEdition === undefined;
	const showDraftOption = hasLiveDraft || viewingDraft;
	const nextEditionNumber = (currentLatestEdition?.number ?? 0) + 1;

	const latest = latestArtifacts(state);
	const [draftSummary, setDraftSummary] = useState<string | null>(null);
	const effectiveSummary = draftSummary ?? state.context.focus.trim();
	const [excludedIds, setExcludedIds] = useState<ReadonlySet<ArtifactId>>(
		() => new Set(),
	);
	const [busyAction, setBusyAction] = useState<
		"finalize" | "review" | "reopen" | null
	>(null);
	const [error, setError] = useState<string | null>(null);
	const [confirmFinalize, setConfirmFinalize] =
		useState<ConfirmFinalizeSnapshot | null>(null);
	const [reopenOpen, setReopenOpen] = useState(false);
	const [reopenReason, setReopenReason] = useState("");
	const focusOutcomeNext = useRef(false);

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

	const selectedDraftArtifacts = latest.filter(
		(item) => !excludedIds.has(item.id),
	);
	const displayedArtifacts: readonly RoomArtifactRecord[] = viewingDraft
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

	function toggleIncluded(id: ArtifactId) {
		setExcludedIds((prev) => {
			const next = new Set(prev);
			if (next.has(id)) {
				next.delete(id);
			} else {
				next.add(id);
			}
			return next;
		});
	}

	async function submitFinalize(snapshot: ConfirmFinalizeSnapshot) {
		if (busyAction !== null) {
			return;
		}
		setError(null);
		setBusyAction("finalize");
		const result = await api.finalizeEdition(delivery.id, {
			summary: snapshot.summary,
			artifactIds: snapshot.artifactIds,
			expectedEditionNumber: snapshot.expectedEditionNumber,
			expectedLatestArtifactIds: snapshot.expectedLatestArtifactIds,
		});
		setBusyAction(null);
		if (!result.ok) {
			setError(errorText(result.error));
			return;
		}
		setDraftSummary(null);
		setExcludedIds(new Set());
		focusOutcomeNext.current = true;
		onSelectEdition(result.value.edition.id);
	}

	function startFinalize() {
		setError(null);
		const snapshot: ConfirmFinalizeSnapshot = {
			expectedEditionNumber: currentLatestEdition?.number ?? 0,
			expectedLatestArtifactIds: latest.map((item) => item.id),
			artifactIds: selectedDraftArtifacts.map((item) => item.id),
			summary: effectiveSummary.trim(),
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
		if (busyAction !== null) {
			return;
		}
		setError(null);
		setBusyAction("review");
		const trimmed = effectiveSummary.trim();
		const result = await api.requestReview(
			delivery.id,
			trimmed === "" ? {} : { summary: trimmed },
		);
		setBusyAction(null);
		if (!result.ok) {
			setError(errorText(result.error));
		}
	}

	async function submitReopen() {
		if (busyAction !== null || selectedEdition === undefined) {
			return;
		}
		setError(null);
		setBusyAction("reopen");
		const trimmed = reopenReason.trim();
		const result = await api.reopenDelivery(delivery.id, {
			fromEditionId: selectedEdition.id,
			...(trimmed === "" ? {} : { reason: trimmed }),
		});
		setBusyAction(null);
		if (!result.ok) {
			setError(errorText(result.error));
			return;
		}
		setReopenOpen(false);
		setReopenReason("");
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

	const content = (
		<>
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
								setError(null);
								onSelectEdition(
									nextVal === "" ? undefined : (nextVal as EditionId),
								);
							}}
						>
							{showDraftOption && (
								<option value="">当前草稿（第 {nextEditionNumber} 版）</option>
							)}
							{editionsDesc.map((edition) => (
								<option key={edition.id} value={edition.id}>
									第 {edition.number} 版 ·{" "}
									{formatMemberName(memberById, edition.finalizedBy)} ·{" "}
									{dateFormat.format(new Date(edition.finalizedAt))}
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
										{dateFormat.format(new Date(selectedEdition.finalizedAt))}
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

					{viewingDraft ? (
						canAccept ? (
							<section className="colophon-section">
								<h2 className="colophon-heading">交付摘要</h2>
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
										onChange={(event) => setDraftSummary(event.target.value)}
									/>
								</label>
							</section>
						) : (
							effectiveSummary !== "" && (
								<section className="colophon-section" aria-label="交付摘要">
									<h2 className="colophon-heading">交付摘要</h2>
									<p className="colophon-summary-text">{effectiveSummary}</p>
								</section>
							)
						)
					) : (
						selectedEdition.summary !== "" && (
							<section className="colophon-section" aria-label="交付摘要">
								<h2 className="colophon-heading">交付摘要</h2>
								<p className="colophon-summary-text">
									{selectedEdition.summary}
								</p>
							</section>
						)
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
								<SingleContributorRow
									label="发起"
									memberId={contributors.ownerId}
									memberById={memberById}
								/>
								<ContributorRow
									label="讨论"
									items={contributors.discussedBy}
									unit="条"
									memberById={memberById}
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
								<SingleContributorRow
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
								onClick={() => {
									setError(null);
									onSelectEdition(undefined);
								}}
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
									onClick={() => {
										setError(null);
										onSelectEdition(currentLatestEdition.id);
									}}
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
							{formatMemberName(memberById, selectedEdition.finalizedBy)}{" "}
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
								onClick={() => {
									setError(null);
									onSelectEdition(currentLatestEdition.id);
								}}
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
					busy={busyAction !== null}
					reopening={busyAction === "reopen"}
					onReasonChange={setReopenReason}
					onClose={() => setReopenOpen(false)}
					onConfirm={() => {
						void submitReopen();
					}}
				/>
			)}
		</>
	);

	return modal ? (
		<dialog
			className="artifact-proof colophon-sheet"
			aria-label={panelLabel}
			ref={dialogRef}
			onCancel={(event) => {
				if (event.target !== event.currentTarget) {
					return;
				}
				event.preventDefault();
				onClose();
			}}
		>
			{content}
		</dialog>
	) : (
		<aside className="artifact-proof colophon-sheet" aria-label={panelLabel}>
			{content}
		</aside>
	);
}
