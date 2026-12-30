import type { MessageImage } from "@pupa/contract/images.ts";
import { type Caller, may } from "@pupa/contract/orgs.ts";
import {
	humanOf,
	invitePermission,
	latestArtifacts,
	latestEdition,
} from "@pupa/contract/room.ts";
import type { Delivery, User } from "@pupa/contract/web-api.ts";
import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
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
	DeliveryColophon,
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
import { useProofPane } from "./use-proof-pane.ts";

type RoomDialog = "none" | "add-agent" | "invite";

function listenNetwork(changed: () => void) {
	window.addEventListener("offline", changed);
	window.addEventListener("online", changed);
	return () => {
		window.removeEventListener("offline", changed);
		window.removeEventListener("online", changed);
	};
}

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
	const offline = useSyncExternalStore(
		listenNetwork,
		() => navigator.onLine === false,
	);
	const [stalledLong, setStalledLong] = useState(false);
	useEffect(() => {
		if (stalledSinceMs === null) return;
		const timer = setTimeout(
			() => setStalledLong(true),
			stalledSinceMs + 15_000 - Date.now(),
		);
		return () => {
			clearTimeout(timer);
			setStalledLong(false);
		};
	}, [stalledSinceMs]);
	const rail = useMemberRail();
	const [panel, setPanel] = useState<"discussion" | "files" | "agreement">(
		"discussion",
	);
	const proof = useProofPane({
		deliveryId: delivery.id,
		state,
		connection,
		rail,
	});
	const { pane, pendingId, submission } = proof;
	const previewId = pane?.kind === "artifact" ? pane.artifactId : null;
	const selectedEditionId =
		pane?.kind === "colophon" ? (pane.editionId ?? null) : null;
	const preview =
		previewId === null ? undefined : state.artifacts.get(previewId);
	const latest = latestArtifacts(state);
	const review = reviewOf(state);
	const currentEdition = latestEdition(state);
	const statusText =
		pendingId !== undefined
			? t("已定稿 · 同步中", "Signed off · Syncing")
			: formatReviewLabel(review, currentEdition?.number);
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
					"邀请须有服务器 Agent 运行权限，你未用的链接已失效。",
					"Inviting now requires permission to run server agents. Your unused links have expired.",
				)
			: null;
	const showRail = rail.open && state.members.length > 0;
	const roster = {
		deliveryId: delivery.id,
		state,
		blocked,
		resting,
		selfId: self?.id,
		inviteNote,
	};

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
							{...roster}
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
								proof.close();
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
									syncingEdition={pendingId !== undefined}
									submission={submission}
									previewId={previewId}
									artifacts={latest}
									unavailable={proof.unavailable}
									state={state}
									memberById={memberById}
									canAccept={self !== undefined}
									onPreview={proof.openArtifact}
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
									aria-expanded={pane?.kind === "colophon"}
									disabled={!loaded}
									onClick={() =>
										pane?.kind === "colophon"
											? proof.close()
											: proof.openColophon()
									}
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
								onPreview={proof.openArtifact}
								onOpenEdition={proof.openColophon}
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
					{pane?.kind === "artifact" && preview && (
						<ArtifactProof
							deliveryId={delivery.id}
							deliveryTitle={delivery.title}
							state={state}
							artifact={preview}
							memberById={memberById}
							canAccept={self !== undefined && pendingId === undefined}
							latestCount={latest.length}
							review={review}
							onSelect={proof.openArtifact}
							onPreviewResult={proof.onPreviewResult}
							onOpenColophon={() => proof.openColophon()}
							onFinalized={proof.onFinalized}
							draft={proof.draft}
							submission={submission}
							onReturnToColophon={
								pane.returnToColophon !== undefined
									? () => proof.openColophon(pane.returnToColophon?.editionId)
									: undefined
							}
							onClose={proof.close}
							modal={!rail.wide}
						/>
					)}
					{pane?.kind === "colophon" && (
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
							editionId={pane.editionId}
							draft={proof.draft}
							onDraftChange={proof.setDraft}
							submission={submission}
							onFinalized={proof.onFinalized}
							justFinalized={
								pane.justFinalized === true &&
								connection === "live" &&
								self !== undefined &&
								currentEdition?.id === pane.editionId &&
								currentEdition?.finalizedBy === self.id
							}
							onSelectEdition={proof.selectEdition}
							onOpenArtifact={(artifact) =>
								proof.openArtifact(artifact, { editionId: pane.editionId })
							}
							onClose={proof.close}
							modal={!rail.wide}
						/>
					)}
				</div>
			</div>
			{showRail && <MemberRail id={rail.railId} {...roster} />}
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
