import { useId } from "react";
import type {
	AgentHost,
	AgentMember,
	HumanMember,
	Member,
} from "../shared/events.ts";
import type { MemberId } from "../shared/ids.ts";
import { Avatar } from "./Avatar.tsx";
import { LaptopIcon, ServerIcon } from "./icons.tsx";
import { hostLabel, modelLabels } from "./labels.ts";

const stackSize = 4;

const isHuman = (member: Member): member is HumanMember =>
	member.kind === "human";

const isAgent = (member: Member): member is AgentMember =>
	member.kind === "agent";

const HostIcon = ({ host }: { host: AgentHost }) => {
	switch (host.kind) {
		case "server":
			return <ServerIcon />;
		case "machine":
			return <LaptopIcon />;
		default: {
			const _exhaustive: never = host;
			return _exhaustive;
		}
	}
};

const PersonRow = ({
	person,
	isMe,
}: {
	person: HumanMember;
	isMe: boolean;
}) => (
	<li className="member-row">
		<Avatar member={person} />
		<span className="member-row-text">
			<span className="member-row-name">
				{person.displayName}
				{isMe && <span className="member-row-me">（你）</span>}
			</span>
			<span className="member-row-detail">@{person.handle}</span>
		</span>
		{person.role === "owner" && (
			<span className="badge badge-owner">所有者</span>
		)}
	</li>
);

const AgentRow = ({ agent }: { agent: AgentMember }) => (
	<li className="member-row">
		<Avatar member={agent} />
		<span className="member-row-text">
			<span className="member-row-name">{agent.displayName}</span>
			<span className="member-row-detail">
				<span>@{agent.handle}</span>
				<span className="member-row-host">
					<HostIcon host={agent.agent.host} />
					<span className="sr-only">运行位置：</span>
					{hostLabel(agent.agent.host)}
				</span>
				<span>{modelLabels[agent.agent.model]}</span>
			</span>
		</span>
	</li>
);

export const MemberPanel = ({
	members,
	selfId,
	inviteNote,
}: {
	members: readonly Member[];
	selfId: MemberId | undefined;
	inviteNote: string | null;
}) => {
	const panelId = useId();
	const people = members.filter(isHuman);
	const agents = members.filter(isAgent);
	if (members.length === 0) return null;
	return (
		<>
			<button
				type="button"
				className="member-button"
				popoverTarget={panelId}
				aria-label={`成员（${members.length}）`}
			>
				<span className="member-stack" aria-hidden="true">
					{members.slice(0, stackSize).map((member) => (
						<Avatar key={member.id} member={member} />
					))}
				</span>
				<span className="member-count" aria-hidden="true">
					{members.length}
				</span>
			</button>
			<div
				id={panelId}
				popover="auto"
				className="popover member-panel"
				role="dialog"
				aria-label="成员"
			>
				<h2 className="member-group-title">人 · {people.length}</h2>
				{inviteNote !== null && <p className="member-note">{inviteNote}</p>}
				<ul className="member-group" aria-label="人">
					{people.map((person) => (
						<PersonRow
							key={person.id}
							person={person}
							isMe={person.id === selfId}
						/>
					))}
				</ul>
				<h2 className="member-group-title">Agent · {agents.length}</h2>
				{agents.length === 0 ? (
					<p className="member-group-empty">还没有 Agent。</p>
				) : (
					<ul className="member-group" aria-label="Agent">
						{agents.map((agent) => (
							<AgentRow key={agent.id} agent={agent} />
						))}
					</ul>
				)}
			</div>
		</>
	);
};
