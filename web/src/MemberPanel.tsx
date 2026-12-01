import type {
	AgentHost,
	AgentMember,
	HumanMember,
	Member,
} from "@pupa/contract/events.ts";
import type { MemberId } from "@pupa/contract/ids.ts";
import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { Avatar } from "./Avatar.tsx";
import { LaptopIcon, ServerIcon } from "./icons.tsx";
import { agentBlockLabels, hostLabel, modelLabel } from "./labels.ts";
import type { AgentBlock, BlockedAgents } from "./readiness.ts";
import { ThinkingMark } from "./ThinkingControls.tsx";

const stackSize = 4;
const memberRailQuery = "(min-width: 1100px)";

const subscribeToRail = (onChange: () => void) => {
	const media = window.matchMedia(memberRailQuery);
	media.addEventListener("change", onChange);
	return () => media.removeEventListener("change", onChange);
};

const railMatches = () => window.matchMedia(memberRailQuery).matches;

type MemberRosterProps = {
	members: readonly Member[];
	blocked: BlockedAgents;
	selfId: MemberId | undefined;
	inviteNote: string | null;
};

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

const AgentRow = ({
	agent,
	block,
}: {
	agent: AgentMember;
	block: AgentBlock | undefined;
}) => (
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
				<span>{modelLabel(agent.agent.runner, agent.agent.model)}</span>
				<ThinkingMark
					runner={agent.agent.runner}
					model={agent.agent.model}
					thinking={agent.agent.thinking}
				/>
			</span>
		</span>
		{block !== undefined && (
			<>
				<span
					className="badge badge-blocked"
					data-state={block.state}
					title={block.hint}
				>
					{agentBlockLabels[block.state]}
				</span>
				<span className="sr-only">{block.hint}</span>
			</>
		)}
	</li>
);

const MemberRoster = ({
	members,
	blocked,
	selfId,
	inviteNote,
}: MemberRosterProps) => {
	const people = members.filter(isHuman);
	const agents = members.filter(isAgent);
	return (
		<>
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
						<AgentRow
							key={agent.id}
							agent={agent}
							block={blocked.get(agent.id)}
						/>
					))}
				</ul>
			)}
		</>
	);
};

export const useMemberRail = () => {
	const wide = useSyncExternalStore(subscribeToRail, railMatches, () => false);
	const railId = useId();
	const [open, setOpen] = useState(false);
	const [trackedWide, setTrackedWide] = useState(wide);
	if (wide !== trackedWide) {
		setTrackedWide(wide);
		if (!wide) setOpen(false);
	}
	const shown = wide && open;

	useEffect(() => {
		if (!shown) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented) return;
			if (document.querySelector("dialog[open]") !== null) return;
			setOpen(false);
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [shown]);

	return {
		wide,
		open: shown,
		railId,
		toggle: () => setOpen((value) => !value),
	};
};

export const MemberPanel = ({
	members,
	blocked,
	selfId,
	inviteNote,
	wide,
	open,
	railId,
	onToggle,
}: MemberRosterProps & {
	wide: boolean;
	open: boolean;
	railId: string;
	onToggle: () => void;
}) => {
	const panelId = useId();
	if (members.length === 0) return null;
	return (
		<>
			<button
				type="button"
				className="member-button"
				popoverTarget={wide ? undefined : panelId}
				aria-expanded={wide ? open : undefined}
				aria-controls={wide && open ? railId : undefined}
				aria-label={`成员（${members.length}）`}
				onClick={wide ? onToggle : undefined}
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
			{!wide && (
				<div
					id={panelId}
					popover="auto"
					className="popover member-panel"
					role="dialog"
					aria-label="成员"
				>
					<MemberRoster
						members={members}
						blocked={blocked}
						selfId={selfId}
						inviteNote={inviteNote}
					/>
				</div>
			)}
		</>
	);
};

export const MemberRail = ({
	id,
	members,
	blocked,
	selfId,
	inviteNote,
}: MemberRosterProps & { id: string }) => {
	if (members.length === 0) return null;
	return (
		<aside id={id} className="member-rail" role="dialog" aria-label="成员">
			<div className="member-rail-drag" aria-hidden="true" />
			<div className="member-roster">
				<MemberRoster
					members={members}
					blocked={blocked}
					selfId={selfId}
					inviteNote={inviteNote}
				/>
			</div>
		</aside>
	);
};
