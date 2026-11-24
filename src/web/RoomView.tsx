import { useMemo, useState } from "react";
import type { Delivery } from "../shared/api.ts";
import type { Member } from "../shared/events.ts";
import { AddAgentDialog, modelLabels } from "./AddAgentDialog.tsx";
import { Avatar } from "./Avatar.tsx";
import { Composer } from "./Composer.tsx";
import { splitPath } from "./format.ts";
import { MenuIcon, PlusIcon, Spinner } from "./icons.tsx";
import { type Connection, useRoomFeed } from "./room-feed.ts";
import { Timeline } from "./Timeline.tsx";

const memberTitle = (member: Member) =>
	member.kind === "agent"
		? `${member.displayName} · @${member.handle} · ${modelLabels[member.agent.model]}`
		: `${member.displayName} · @${member.handle}`;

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

export const RoomView = ({
	delivery,
	onOpenNav,
}: {
	delivery: Delivery;
	onOpenNav: () => void;
}) => {
	const { state, connection } = useRoomFeed(delivery.id);
	const [addingAgent, setAddingAgent] = useState(false);
	const [followSignal, setFollowSignal] = useState(0);
	const memberById = useMemo(
		() => new Map(state.members.map((member) => [member.id, member])),
		[state.members],
	);
	const notice = connectionNotice(connection);

	return (
		<div className="room">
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
						<WorkspacePath path={delivery.workspaceDir} />
					</div>
					<ul className="member-stack" aria-label="成员">
						{state.members.map((member) => (
							<li key={member.id} title={memberTitle(member)}>
								<Avatar member={member} />
								<span className="sr-only">{memberTitle(member)}</span>
							</li>
						))}
					</ul>
					<button
						type="button"
						className="button"
						onClick={() => setAddingAgent(true)}
					>
						<PlusIcon />
						添加 Agent
					</button>
				</div>
			</header>
			{notice !== null && (
				<div className="banner" role="status" data-connection={connection}>
					{connection === "reconnecting" && <Spinner />}
					{notice}
				</div>
			)}
			<Timeline
				delivery={delivery}
				state={state}
				memberById={memberById}
				followSignal={followSignal}
				onAddAgent={() => setAddingAgent(true)}
			/>
			<Composer
				delivery={delivery}
				members={state.members}
				onSent={() => setFollowSignal((count) => count + 1)}
			/>
			{addingAgent && (
				<AddAgentDialog
					deliveryId={delivery.id}
					onClose={() => setAddingAgent(false)}
				/>
			)}
		</div>
	);
};
