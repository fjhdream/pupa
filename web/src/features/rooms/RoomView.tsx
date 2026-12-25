import type { ArtifactId, EditionId } from "@pupa/contract/ids.ts";
import type { MessageImage } from "@pupa/contract/images.ts";
import { type Caller, may } from "@pupa/contract/orgs.ts";
import {
	humanOf,
	invitePermission,
	latestArtifacts,
	latestEdition,
	type RoomArtifactRecord,
} from "@pupa/contract/room.ts";
import type { Delivery, User } from "@pupa/contract/web-api.ts";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { CopyDiagnosticsAction } from "../../diagnostics/index.ts";
import { locale, t } from "../../i18n.ts";
import {
	DiscussionIcon,
	MenuIcon,
	Spinner,
	VersionsIcon,
} from "../../icons.tsx";
import { mark, perfNow, recordPhase, resetRoomPerf } from "../../perf.ts";
import { useAgentReadiness } from "../../readiness.ts";
import { formatReviewLabel, type Review, reviewOf } from "../../review.ts";
import { ContextCard } from "../context/index.ts";
import {
	ArtifactPanel,
	ArtifactProof,
	type ColophonDraft,
	DeliveryColophon,
	emptyColophonDraft,
} from "../deliverables/index.ts";
import { AddAgentDialog } from "../machines/index.ts";
import { Composer } from "./Composer.tsx";
import { DiscussionQuotes } from "./DiscussionQuotes.tsx";
import { InviteDialog } from "./InviteDialog.tsx";
import { MemberPanel, MemberRail, useMemberRail } from "./MemberPanel.tsx";
import { HistoryPages, historyPages } from "./message-pages.ts";
import { reconnectAction, reconnectReason, roomBanner } from "./room-banner.ts";
import { useRoomFeed } from "./room-feed.ts";
import { Timeline } from "./Timeline.tsx";

type RoomDialog = "none" | "add-agent" | "invite";

type ProofPane =
	| { kind: "colophon"; editionId?: EditionId; justFinalized?: boolean }
	| {
			kind: "artifact";
			artifactId: ArtifactId;
			returnToColophon?: { editionId?: EditionId };
	  };

export const RoomView = ({
	me,
	caller,
	orgName,
	delivery,
	onReview,
	onReconnect,
	onOpenNav,
	onOpenMachines,
	sandboxAgents,
}: {
	me: User;
	caller: Caller;
	sandboxAgents: boolean;
	orgName: string | undefined;
	delivery: Delivery;
	onReconnect: () => void;
	onReview: (id: Delivery["id"], status: Review) => void;
	onOpenNav: () => void;
	onOpenMachines: () => void;
}) => {
	const renderStart = useRef<number | null>(null);
	renderStart.current = perfNow();
	const openedDelivery = useRef<Delivery["id"] | null>(null);
	if (openedDelivery.current !== delivery.id) {
		openedDelivery.current = delivery.id;
		resetRoomPerf();
		mark("pupa:room-open");
	}
	useLayoutEffect(() => {
		if (renderStart.current !== null) {
			recordPhase("reactCommit", renderStart.current);
			renderStart.current = null;
		}
	});
	const {
		state,
		connection,
		stale,
		consecutiveFailures,
		stalledSinceMs,
		lastTraceId,
	} = useRoomFeed(delivery.id);
	const previousConnection = useRef(connection);
	useEffect(() => {
		if (previousConnection.current === "reconnecting" && connection === "live")
			onReconnect();
		previousConnection.current = connection;
	}, [connection, onReconnect]);
	const { blocked, resting } = useAgentReadiness(delivery.id, state.members);
	const pages = useMemo(() => historyPages(delivery.id), [delivery.id]);
	const [dialog, setDialog] = useState<RoomDialog>("none");
	const [sending, setSending] = useState(false);
	const [cited, setCited] = useState<{
		seq: number;
		image: MessageImage;
	} | null>(null);
	const citeAttachment = useCallback((image: MessageImage) => {
		setCited((prev) => ({ seq: (prev?.seq ?? 0) + 1, image }));
	}, []);
	const [offline, setOffline] = useState(() => navigator.onLine === false);
	const [stalledLong, setStalledLong] = useState(false);
	useEffect(() => {
		if (connection !== "reconnecting" || stalledSinceMs === null) {
			setStalledLong(false);
			return;
		}
		const remaining = 15_000 - (Date.now() - stalledSinceMs);
		if (remaining <= 0) {
			setStalledLong(true);
			return;
		}
		const timer = setTimeout(() => setStalledLong(true), remaining);
		return () => clearTimeout(timer);
	}, [connection, stalledSinceMs]);
	useEffect(() => {
		const onOffline = () => setOffline(true);
		const onOnline = () => setOffline(false);
		window.addEventListener("offline", onOffline);
		window.addEventListener("online", onOnline);
		return () => {
			window.removeEventListener("offline", onOffline);
			window.removeEventListener("online", onOnline);
		};
	}, []);
	const rail = useMemberRail();
	const [panel, setPanel] = useState<"discussion" | "files" | "agreement">(
		"discussion",
	);
	const [proofPane, setProofPane] = useState<ProofPane | null>(null);
	const opener = useRef<HTMLElement | null>(null);
	function rememberOpener() {
		const active = document.activeElement;
		if (
			active instanceof HTMLElement &&
			active !== document.body &&
			!active.closest(".artifact-proof")
		) {
			opener.current = active;
			return true;
		}
		return false;
	}
	useLayoutEffect(() => {
		if (proofPane !== null || !opener.current) return;
		const target = opener.current;
		opener.current = null;
		if (target.isConnected) target.focus({ preventScroll: true });
		if (document.activeElement !== target) {
			document
				.querySelector<HTMLElement>(".artifact-compact-toggle")
				?.focus({ preventScroll: true });
		}
	}, [proofPane]);
	// The POST may finish before the room stream. Keep its id even if the sheet closes.
	const [confirmedId, setConfirmedId] = useState<EditionId>();
	const [saving, setSaving] = useState(false);
	const stream = useRef(0);
	useLayoutEffect(() => {
		if (connection !== "live") {
			stream.current++;
			setProofPane((current) =>
				current?.kind === "colophon" && current.justFinalized
					? { ...current, justFinalized: false }
					: current,
			);
		}
	}, [connection]);
	const pendingId =
		confirmedId !== undefined && !state.editions.has(confirmedId)
			? confirmedId
			: undefined;
	const [colophonDraft, setColophonDraft] =
		useState<ColophonDraft>(emptyColophonDraft);
	const [unavailable, setUnavailable] = useState<ReadonlySet<ArtifactId>>(
		() => new Set(),
	);
	const onPreviewResult = useCallback((id: ArtifactId, failed: boolean) => {
		setUnavailable((current) => {
			if (current.has(id) === failed) return current;
			const next = new Set(current);
			if (failed) {
				next.add(id);
			} else {
				next.delete(id);
			}
			return next;
		});
	}, []);
	const previewId =
		proofPane?.kind === "artifact" ? proofPane.artifactId : null;
	const selectedEditionId =
		proofPane?.kind === "colophon" ? (proofPane.editionId ?? null) : null;
	const preview =
		previewId === null ? undefined : state.artifacts.get(previewId);
	const selectProof = (artifact: RoomArtifactRecord) => {
		const external = rememberOpener();
		if (rail.open) rail.toggle();
		setProofPane((current) => ({
			kind: "artifact",
			artifactId: artifact.id,
			...(!external &&
			current?.kind === "artifact" &&
			current.returnToColophon !== undefined
				? { returnToColophon: current.returnToColophon }
				: {}),
		}));
	};
	const latest = latestArtifacts(state);
	const review = reviewOf(state);
	const currentEdition = latestEdition(state);
	const statusText =
		pendingId !== undefined
			? t("已定稿 · 同步中", "Signed off · Syncing")
			: formatReviewLabel(review, currentEdition?.number);
	function selectEdition(editionId = pendingId) {
		if (editionId !== undefined && !state.editions.has(editionId)) {
			setConfirmedId(editionId);
		}
		setProofPane({
			kind: "colophon",
			...(editionId === undefined ? {} : { editionId }),
		});
	}
	function openColophon(editionId = pendingId) {
		rememberOpener();
		if (rail.open) rail.toggle();
		selectEdition(
			editionId ?? (review === "final" ? currentEdition?.id : undefined),
		);
	}
	function toggleColophon() {
		if (proofPane?.kind === "colophon") {
			setProofPane(null);
			return;
		}
		openColophon();
	}
	const submissionStream = stream.current;
	function onFinalized(editionId: EditionId) {
		setConfirmedId(editionId);
		setColophonDraft((current) =>
			current === colophonDraft ? emptyColophonDraft : current,
		);
		const focus = document.activeElement;
		if (focus && focus !== document.body && !focus.closest(".artifact-proof")) {
			return;
		}
		const justFinalized =
			connection === "live" && stream.current === submissionStream;
		setProofPane((current) =>
			current === proofPane
				? { kind: "colophon", editionId, justFinalized }
				: current,
		);
	}
	const loaded = state.lastSeq > 0;
	useEffect(() => {
		if (loaded) onReview(delivery.id, review);
	}, [loaded, delivery.id, review, onReview]);
	const memberById = useMemo(
		() => new Map(state.members.map((member) => [member.id, member])),
		[state.members],
	);
	const self = humanOf(state, me.id);
	const mayRunServerAgents = may("runServerAgents", caller);
	const mayRunSandboxAgents = sandboxAgents && may("runSandboxAgents", caller);
	const permission = invitePermission(state, {
		id: me.id,
		mayRunServerAgents,
	});
	useEffect(() => {
		if (dialog === "invite" && permission.kind !== "allowed") setDialog("none");
	}, [dialog, permission.kind]);
	const notice = roomBanner(connection, stale, offline);
	const reconnecting = !offline && connection === "reconnecting";
	const showBannerDiag =
		connection === "broken" ||
		(reconnecting && (consecutiveFailures >= 3 || stalledLong));
	const briefReconnect = reconnecting && !showBannerDiag;
	const close = () => setDialog("none");
	const inviteNote =
		permission.kind === "admin-only" && permission.isOwner
			? t(
					"已有服务器 Agent，邀请需有运行权限。你发出的未用链接已失效。",
					"Inviting members now requires permission to run server agents. Your unused invite links have expired.",
				)
			: null;
	const showRail = rail.open && state.members.length > 0;

	return (
		<div className="room" data-members={showRail ? "open" : "closed"}>
			<div className="room-body">
				<header className="room-header">
					<div className="column room-header-inner">
						<button
							type="button"
							className="icon-button nav-toggle"
							aria-label={t("打开交付列表", "Open delivery list")}
							title={t("打开交付列表", "Open delivery list")}
							onClick={onOpenNav}
						>
							<MenuIcon />
						</button>
						<div className="room-heading">
							<h1 className="room-title" title={delivery.title}>
								{delivery.title}
							</h1>
							{loaded && (review !== "working" || pendingId !== undefined) && (
								<span
									className="room-status"
									data-review={pendingId !== undefined ? "final" : review}
									role="status"
								>
									<span aria-hidden="true" className="review-dot" />
									{statusText}
								</span>
							)}
						</div>
						<MemberPanel
							deliveryId={delivery.id}
							state={state}
							blocked={blocked}
							resting={resting}
							selfId={self?.id}
							inviteNote={inviteNote}
							wide={rail.wide}
							onInvite={
								permission.kind === "allowed"
									? () => setDialog("invite")
									: undefined
							}
							onAddAgent={() => setDialog("add-agent")}
							open={showRail}
							railId={rail.railId}
							onToggle={() => {
								setProofPane(null);
								rail.toggle();
							}}
						/>
					</div>
				</header>
				{notice !== null && !briefReconnect && (
					<div
						className={showBannerDiag ? "banner diag-banner-row" : "banner"}
						role="status"
						data-connection={connection}
						data-stale={stale}
					>
						{reconnecting && <Spinner />}
						{notice}
						{showBannerDiag && (
							<CopyDiagnosticsAction
								variant="banner"
								fault={{
									kind: "sse",
									visibility: connection === "broken" ? "ui-visible" : "silent",
									faultClass: "system",
									code:
										connection === "broken"
											? "malformed_frame"
											: "reconnect_stalled",
									lastSeq: state.lastSeq,
									uiMessageShown: notice,
									surfaceMessage:
										connection === "broken"
											? "Malformed SSE frame halted room feed"
											: `SSE reconnecting (failures=${consecutiveFailures})`,
									primarySlice: "sse",
								}}
								causal={{
									deliveryId: delivery.id,
									lastSeq: state.lastSeq,
									...(lastTraceId !== undefined
										? { traceId: lastTraceId }
										: {}),
								}}
							/>
						)}
					</div>
				)}
				<div className="room-workbench">
					<div className="room-body">
						<div className="column">
							<div className="context-slot">
								<button
									type="button"
									className="discussion-toggle"
									aria-pressed={panel === "discussion"}
									onClick={() => setPanel("discussion")}
								>
									<DiscussionIcon />
									<span className="tab-long">{t("讨论", "Discussion")}</span>
									{locale() === "en" && <span className="tab-short">Chat</span>}
								</button>
								<ArtifactPanel
									deliveryId={delivery.id}
									syncingEdition={pendingId !== undefined || saving}
									artifacts={latest}
									unavailable={unavailable}
									state={state}
									memberById={memberById}
									canAccept={self !== undefined}
									onPreview={selectProof}
									open={panel === "files"}
									setOpen={(value) => setPanel(value ? "files" : "discussion")}
								/>
								<ContextCard
									userId={me.id}
									loaded={loaded}
									lastSeq={state.lastSeq}
									deliveryId={delivery.id}
									context={state.context}
									open={panel === "agreement"}
									setOpen={(value) =>
										setPanel(value ? "agreement" : "discussion")
									}
								/>
								<button
									type="button"
									className="colophon-toggle"
									aria-label={t("交付印本", "Delivery edition")}
									aria-expanded={proofPane?.kind === "colophon"}
									onClick={toggleColophon}
								>
									<VersionsIcon />
									<span className="tab-long">
										<span className="colophon-toggle-prefix">
											{t("交付", "Delivery ")}
										</span>
										{t("印本", "edition")}
									</span>
									{locale() === "en" && (
										<span className="tab-short">Edition</span>
									)}
								</button>
								{briefReconnect && (
									<div
										className="banner banner-brief"
										role="status"
										data-connection={connection}
										data-stale={stale}
									>
										<Spinner />
										<span>
											<span className="banner-reason">{reconnectReason()}</span>
											{reconnectAction()}
										</span>
									</div>
								)}
							</div>
						</div>
						<HistoryPages value={pages}>
							<Timeline
								previewId={previewId}
								selectedEditionId={selectedEditionId}
								delivery={delivery}
								state={state}
								memberById={memberById}
								selfId={self?.id}
								onPreview={selectProof}
								onOpenEdition={openColophon}
								blocked={blocked}
								onCiteAttachment={sending ? undefined : citeAttachment}
							/>
						</HistoryPages>
						<Composer
							key={`${me.id}:${delivery.id}`}
							userId={me.id}
							deliveryId={delivery.id}
							selfId={self?.id}
							members={state.members}
							blocked={blocked}
							citedAttachment={cited}
							onSendingChange={setSending}
						/>
					</div>
					{proofPane?.kind === "artifact" && preview && (
						<ArtifactProof
							deliveryId={delivery.id}
							deliveryTitle={delivery.title}
							state={state}
							artifact={preview}
							memberById={memberById}
							canAccept={self !== undefined && pendingId === undefined}
							latestCount={latest.length}
							review={review}
							onSelect={selectProof}
							onPreviewResult={onPreviewResult}
							onOpenColophon={() => openColophon()}
							onFinalized={onFinalized}
							draft={colophonDraft}
							saving={saving}
							onSavingChange={setSaving}
							onReturnToColophon={
								proofPane.returnToColophon !== undefined
									? () => openColophon(proofPane.returnToColophon?.editionId)
									: undefined
							}
							onClose={() => setProofPane(null)}
							modal={!rail.wide}
						/>
					)}
					{proofPane?.kind === "colophon" && (
						<DeliveryColophon
							delivery={delivery}
							state={state}
							memberById={memberById}
							renderDiscussion={(memberId, chip, upToSeq) => (
								<HistoryPages value={pages}>
									<DiscussionQuotes
										items={state.items}
										memberId={memberId}
										upToSeq={upToSeq}
									>
										{chip}
									</DiscussionQuotes>
								</HistoryPages>
							)}
							canAccept={self !== undefined && pendingId === undefined}
							editionId={proofPane.editionId}
							draft={colophonDraft}
							onDraftChange={setColophonDraft}
							saving={saving}
							onSavingChange={setSaving}
							onFinalized={onFinalized}
							justFinalized={
								proofPane.justFinalized === true &&
								connection === "live" &&
								self !== undefined &&
								currentEdition?.id === proofPane.editionId &&
								currentEdition?.finalizedBy === self.id
							}
							onSelectEdition={selectEdition}
							onOpenArtifact={(artifact) => {
								if (rail.open) {
									rail.toggle();
								}
								setProofPane({
									kind: "artifact",
									artifactId: artifact.id,
									returnToColophon: { editionId: proofPane.editionId },
								});
							}}
							onClose={() => setProofPane(null)}
							modal={!rail.wide}
						/>
					)}
				</div>
			</div>
			{showRail && (
				<MemberRail
					id={rail.railId}
					deliveryId={delivery.id}
					state={state}
					blocked={blocked}
					resting={resting}
					selfId={self?.id}
					inviteNote={inviteNote}
				/>
			)}
			{dialog === "add-agent" && (
				<AddAgentDialog
					members={state.members}
					deliveryId={delivery.id}
					canUseServer={mayRunServerAgents}
					canUseSandbox={mayRunSandboxAgents}
					onOpenMachines={onOpenMachines}
					onClose={close}
				/>
			)}
			{dialog === "invite" && permission.kind === "allowed" && (
				<InviteDialog orgName={orgName} delivery={delivery} onClose={close} />
			)}
		</div>
	);
};
