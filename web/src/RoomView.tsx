import { type Caller, may } from "@pupa/contract/orgs.ts";
import { humanOf, invitePermission } from "@pupa/contract/room.ts";
import type { Delivery, User } from "@pupa/contract/web-api.ts";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { AddAgentDialog } from "./AddAgentDialog.tsx";
import { Composer } from "./Composer.tsx";
import { ContextCard } from "./ContextCard.tsx";
import { splitPath } from "./format.ts";
import { InviteDialog } from "./InviteDialog.tsx";
import { MenuIcon, PlusIcon, Spinner, UserPlusIcon } from "./icons.tsx";
import { MemberPanel, MemberRail, useMemberRail } from "./MemberPanel.tsx";
import { useOffers } from "./mode.ts";
import { mark, perfNow, recordPhase, resetRoomPerf } from "./perf.ts";
import { useBlockedAgents } from "./readiness.ts";
import { type Connection, useRoomFeed } from "./room-feed.ts";
import { Timeline } from "./Timeline.tsx";

const WorkspacePath = ({ path }: { path: string }) => {
	const { head, tail } = splitPath(path);
	return (
		<code className="path" title={path}>
			<span className="path-head">{head}</span>
			<span className="path-tail">{tail}</span>
		</code>
	);
};

const connectionNotice = (connection: Connection) => {
	switch (connection) {
		case "connecting":
		case "live":
			return null;
		case "reconnecting":
			return "连接已断开，正在重新连接…";
		case "broken":
			return "收到了无法识别的更新，实时同步已停止。请刷新页面。";
		default: {
			const _exhaustive: never = connection;
			return _exhaustive;
		}
	}
};

type RoomDialog = "none" | "add-agent" | "invite";

export const RoomView = ({
	me,
	caller,
	delivery,
	onOpenNav,
	onOpenMachines,
}: {
	me: User;
	// Who the person is in the delivery's org.
	caller: Caller;
	delivery: Delivery;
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
	const { state, connection, stale } = useRoomFeed(delivery.id);
	const blocked = useBlockedAgents(delivery.id);
	const [dialog, setDialog] = useState<RoomDialog>("none");
	const [followSignal, setFollowSignal] = useState(0);
	const rail = useMemberRail();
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
	const notice =
		connectionNotice(connection) ??
		(stale ? "Pupa 已更新，刷新页面后才能看到全部内容。" : null);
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
							onClick={onOpenNav}
						>
							<MenuIcon />
						</button>
						<div className="room-heading">
							<h1 className="room-title">{delivery.title}</h1>
							{delivery.workspaceDir !== null && (
								<WorkspacePath path={delivery.workspaceDir} />
							)}
						</div>
						<MemberPanel
							members={state.members}
							blocked={blocked}
							selfId={self?.id}
							inviteNote={inviteNote}
							wide={rail.wide}
							open={showRail}
							railId={rail.railId}
							onToggle={rail.toggle}
						/>
						{offers.otherPeople && permission.kind === "allowed" && (
							<button
								type="button"
								className="button room-action"
								onClick={() => setDialog("invite")}
							>
								<UserPlusIcon />
								<span className="button-label">邀请成员</span>
							</button>
						)}
						<button
							type="button"
							className="button room-action"
							onClick={() => setDialog("add-agent")}
						>
							<PlusIcon />
							<span className="button-label">添加 Agent</span>
						</button>
					</div>
				</header>
				{notice !== null && (
					<div
						className="banner"
						role="status"
						data-connection={connection}
						data-stale={stale}
					>
						{connection === "reconnecting" && <Spinner />}
						{notice}
					</div>
				)}
				<div className="column context-slot">
					<ContextCard
						key={delivery.id}
						deliveryId={delivery.id}
						context={state.context}
					/>
				</div>
				<Timeline
					delivery={delivery}
					state={state}
					memberById={memberById}
					followSignal={followSignal}
					onAddAgent={() => setDialog("add-agent")}
					blocked={blocked}
				/>
				<Composer
					deliveryId={delivery.id}
					selfId={self?.id}
					members={state.members}
					blocked={blocked}
					onSent={() => setFollowSignal((count) => count + 1)}
				/>
			</div>
			{showRail && (
				<MemberRail
					id={rail.railId}
					members={state.members}
					blocked={blocked}
					selfId={self?.id}
					inviteNote={inviteNote}
				/>
			)}
			{dialog === "add-agent" && (
				<AddAgentDialog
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
