import type { ArtifactId } from "@pupa/contract/ids.ts";
import type { MessageImage } from "@pupa/contract/images.ts";
import { type Caller, may } from "@pupa/contract/orgs.ts";
import {
	humanOf,
	invitePermission,
	latestArtifacts,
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
import { BotPlusIcon, MenuIcon, Spinner, UserPlusIcon } from "../../icons.tsx";
import { useOffers } from "../../mode.ts";
import { mark, perfNow, recordPhase, resetRoomPerf } from "../../perf.ts";
import { useBlockedAgents } from "../../readiness.ts";
import { type Review, reviewLabels, reviewOf } from "../../review.ts";
import { AddAgentDialog } from "../machines/index.ts";
import { ArtifactPanel } from "./ArtifactPanel.tsx";
import { ArtifactProof } from "./ArtifactProof.tsx";
import { Composer } from "./Composer.tsx";
import { ContextCard } from "./ContextCard.tsx";
import { InviteDialog } from "./InviteDialog.tsx";
import { MemberPanel, MemberRail, useMemberRail } from "./MemberPanel.tsx";
import { HistoryPages, historyPages } from "./message-pages.ts";
import { reconnectingBanner, roomBanner } from "./room-banner.ts";
import { useRoomFeed } from "./room-feed.ts";
import { Timeline } from "./Timeline.tsx";

type RoomDialog = "none" | "add-agent" | "invite";

const actionStart = reconnectingBanner.indexOf("，") + 1;

export const RoomView = ({
	me,
	caller,
	delivery,
	onReview,
	onReconnect,
	onOpenNav,
	onOpenMachines,
}: {
	me: User;
	caller: Caller;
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
	const offers = useOffers();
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
	const blocked = useBlockedAgents(delivery.id);
	const pages = useMemo(() => historyPages(delivery.id), [delivery.id]);
	const [dialog, setDialog] = useState<RoomDialog>("none");
	const [followSignal, setFollowSignal] = useState(0);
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
	const [previewId, setPreviewId] = useState<ArtifactId | null>(null);
	const preview =
		previewId === null ? undefined : state.artifacts.get(previewId);
	const selectProof = (artifact: RoomArtifactRecord) => {
		if (rail.open) rail.toggle();
		setPreviewId(artifact.id);
	};
	const latest = latestArtifacts(state);
	const review = reviewOf(latest, state.acceptedArtifacts);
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
	const permission = invitePermission(state, {
		id: me.id,
		mayRunServerAgents,
	});
	const notice = roomBanner(connection, stale, offline, !offers.otherComputers);
	const showBannerDiag =
		connection === "broken" ||
		(notice === reconnectingBanner &&
			(consecutiveFailures >= 3 || stalledLong));
	const briefReconnect = notice === reconnectingBanner && !showBannerDiag;
	const close = () => setDialog("none");
	const inviteNote =
		permission.kind === "admin-only" && permission.isOwner
			? "这个交付里有在服务器上运行的 Agent，所以只有管理员能邀请新成员。你发出的、还没用掉的邀请链接也已失效。需要加人时，请管理员来邀请。"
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
							aria-label="打开交付列表"
							title="打开交付列表"
							onClick={onOpenNav}
						>
							<MenuIcon />
						</button>
						<div className="room-heading">
							<h1 className="room-title" title={delivery.title}>
								{delivery.title}
							</h1>
							{loaded && review !== "working" && (
								<span
									className="room-status"
									data-review={review}
									role="status"
								>
									<span aria-hidden="true" className="review-dot" />
									{reviewLabels[review]}
								</span>
							)}
						</div>
						<MemberPanel
							deliveryId={delivery.id}
							state={state}
							blocked={blocked}
							selfId={self?.id}
							inviteNote={inviteNote}
							wide={rail.wide}
							open={showRail}
							railId={rail.railId}
							onToggle={() => {
								setPreviewId(null);
								rail.toggle();
							}}
						/>
						{offers.otherPeople && permission.kind === "allowed" && (
							<button
								type="button"
								className="button room-action"
								aria-label="邀请成员"
								title="邀请成员"
								onClick={() => setDialog("invite")}
							>
								<UserPlusIcon />
								<span className="button-label">邀请成员</span>
							</button>
						)}
						<button
							type="button"
							className="button room-action"
							aria-label="添加 Agent"
							title="添加 Agent"
							onClick={() => setDialog("add-agent")}
						>
							<BotPlusIcon />
							<span className="button-label">添加 Agent</span>
						</button>
					</div>
				</header>
				{notice !== null && !briefReconnect && (
					<div
						className={showBannerDiag ? "banner diag-banner-row" : "banner"}
						role="status"
						data-connection={connection}
						data-stale={stale}
					>
						{notice === reconnectingBanner && <Spinner />}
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
									讨论
								</button>
								<ArtifactPanel
									deliveryId={delivery.id}
									artifacts={latest}
									state={state}
									memberById={memberById}
									canAccept={self !== undefined}
									onPreview={selectProof}
									open={panel === "files"}
									setOpen={(value) => setPanel(value ? "files" : "discussion")}
								/>
								<ContextCard
									loaded={loaded}
									deliveryId={delivery.id}
									context={state.context}
									open={panel === "agreement"}
									setOpen={(value) =>
										setPanel(value ? "agreement" : "discussion")
									}
								/>
								{briefReconnect && (
									<div
										className="banner banner-brief"
										role="status"
										data-connection={connection}
										data-stale={stale}
									>
										<Spinner />
										<span>
											<span className="banner-reason">
												{notice.slice(0, actionStart)}
											</span>
											{notice.slice(actionStart)}
										</span>
									</div>
								)}
							</div>
						</div>
						<HistoryPages value={pages}>
							<Timeline
								previewId={previewId}
								delivery={delivery}
								state={state}
								memberById={memberById}
								onPreview={selectProof}
								followSignal={followSignal}
								onAddAgent={() => setDialog("add-agent")}
								blocked={blocked}
								onCiteAttachment={citeAttachment}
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
							onSent={() => setFollowSignal((count) => count + 1)}
						/>
					</div>
					{preview && (
						<ArtifactProof
							deliveryId={delivery.id}
							state={state}
							artifact={preview}
							memberById={memberById}
							canAccept={self !== undefined}
							onSelect={selectProof}
							onClose={() => setPreviewId(null)}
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
					selfId={self?.id}
					inviteNote={inviteNote}
				/>
			)}
			{dialog === "add-agent" && (
				<AddAgentDialog
					members={state.members}
					deliveryId={delivery.id}
					canUseServer={offers.serverAgents && mayRunServerAgents}
					onOpenMachines={onOpenMachines}
					onClose={close}
				/>
			)}
			{dialog === "invite" && (
				<InviteDialog deliveryId={delivery.id} onClose={close} />
			)}
		</div>
	);
};
