import type { HumanMember } from "@pupa/contract/events.ts";
import type { DeliveryId, MemberId } from "@pupa/contract/ids.ts";
import { type RoomState, workspaceOfMember } from "@pupa/contract/room.ts";
import { useId, useRef, useState, useSyncExternalStore } from "react";
import { Avatar } from "../../Avatar.tsx";
import type { BlockedAgents, RestingAgents } from "../../agent-readiness.ts";
import { usePanelEscape } from "../../Dialog.tsx";
import { t } from "../../i18n.ts";
import { AgentIcon, BotPlusIcon, UserPlusIcon } from "../../icons.tsx";
import { AgentRow } from "./AgentRow.tsx";
import { hasWorkspaceSyncError } from "./workspace-view.ts";

const stackSize = 4;

function mediaQuery(query: string) {
	return {
		subscribe: (onChange: () => void) => {
			const media = window.matchMedia(query);
			media.addEventListener("change", onChange);
			return () => media.removeEventListener("change", onChange);
		},
		matches: () => window.matchMedia(query).matches,
	};
}

const railWidth = mediaQuery("(min-width: 1100px)");
const compactWidth = mediaQuery("(max-width: 650px)");

function useMedia({ subscribe, matches }: ReturnType<typeof mediaQuery>) {
	return useSyncExternalStore(subscribe, matches, () => false);
}

interface MemberRosterProps {
	deliveryId: DeliveryId;
	state: RoomState;
	blocked: BlockedAgents;
	resting: RestingAgents;
	selfId: MemberId | undefined;
	inviteNote: string | null;
}

function HumanRow({ person, isMe }: { person: HumanMember; isMe: boolean }) {
	return (
		<li className="member-row">
			<Avatar member={person} />
			<div className="member-row-name">
				<span title={person.displayName}>{person.displayName}</span>
				<span className="sr-only">{t("真人", "Human")}</span>
				{isMe && <span className="member-row-me">{t("（你）", " (you)")}</span>}
				{person.role === "owner" && (
					<span className="badge badge-owner">{t("所有者", "Owner")}</span>
				)}
			</div>
			<span className="member-row-handle">@{person.handle}</span>
		</li>
	);
}

function MemberRoster({
	deliveryId,
	state,
	blocked,
	resting,
	selfId,
	inviteNote,
}: MemberRosterProps) {
	return (
		<>
			{inviteNote !== null && <p className="member-note">{inviteNote}</p>}
			{state.members.some((member) => member.kind === "agent") && (
				<p className="member-legend" aria-hidden="true">
					<AgentIcon />
					{t("表示 Agent", "marks agents")}
				</p>
			)}
			<ul className="member-list" aria-label={t("成员", "Members")}>
				{state.members.map((member) =>
					member.kind === "human" ? (
						<HumanRow
							key={member.id}
							person={member}
							isMe={member.id === selfId}
						/>
					) : (
						<AgentRow
							key={member.id}
							deliveryId={deliveryId}
							agent={member}
							workspace={workspaceOfMember(state, member.id)}
							block={blocked.get(member.id)}
							resting={resting.get(member.id)}
						/>
					),
				)}
			</ul>
		</>
	);
}

export function useMemberRail() {
	const wide = useMedia(railWidth);
	const railId = useId();
	const [open, setOpen] = useState(false);
	const [trackedWide, setTrackedWide] = useState(wide);
	if (wide !== trackedWide) {
		setTrackedWide(wide);
		if (!wide) {
			setOpen(false);
		}
	}
	const shown = wide && open;

	usePanelEscape(shown, "members", () => {
		setOpen(false);
		document.querySelector<HTMLElement>(`[aria-controls="${railId}"]`)?.focus();
	});

	return {
		wide,
		open: shown,
		railId,
		toggle: () => setOpen((value) => !value),
	};
}

export function MemberPanel({
	wide,
	open,
	railId,
	onToggle,
	onInvite,
	onAddAgent,
	...roster
}: MemberRosterProps & {
	wide: boolean;
	open: boolean;
	railId: string;
	onToggle: () => void;
	onInvite: (() => void) | undefined;
	onAddAgent: () => void;
}) {
	const { state } = roster;
	const panelId = useId();
	const compact = useMedia(compactWidth);
	const trigger = useRef<HTMLButtonElement>(null);
	if (state.members.length === 0) {
		return null;
	}
	const syncAlert = hasWorkspaceSyncError(state);
	function launch(action: () => void) {
		if (compact) {
			document.getElementById(panelId)?.hidePopover();
			trigger.current?.focus();
		}
		action();
	}
	const actions = (
		<>
			{onInvite && (
				<button
					type="button"
					className="button room-action"
					onClick={() => launch(onInvite)}
				>
					<UserPlusIcon />
					{t("邀请成员", "Invite members")}
				</button>
			)}
			<button
				type="button"
				className="button room-action"
				onClick={() => launch(onAddAgent)}
			>
				<BotPlusIcon />
				{t("添加 Agent", "Add agent")}
			</button>
		</>
	);
	return (
		<>
			<button
				type="button"
				className="member-button"
				ref={trigger}
				aria-haspopup="dialog"
				popoverTarget={wide ? undefined : panelId}
				aria-expanded={wide ? open : undefined}
				aria-controls={wide && open ? railId : undefined}
				aria-label={
					syncAlert
						? t(
								`成员（${state.members.length}，同步异常）`,
								`Members (${state.members.length}, sync error)`,
							)
						: t(
								`成员（${state.members.length}）`,
								`Members (${state.members.length})`,
							)
				}
				onClick={wide ? onToggle : undefined}
			>
				<span className="member-stack" aria-hidden="true">
					{state.members.slice(0, stackSize).map((member) => (
						<Avatar key={member.id} member={member} />
					))}
				</span>
				<span className="member-count" aria-hidden="true">
					{compact && t("成员 ", "Members ")}
					{state.members.length}
				</span>
				{syncAlert && <span className="member-alert-dot" aria-hidden="true" />}
			</button>
			{!compact && actions}
			{!wide && (
				<div
					id={panelId}
					popover="auto"
					className="popover member-panel"
					role="dialog"
					aria-label={t("成员", "Members")}
				>
					{compact && <div className="member-actions">{actions}</div>}
					<MemberRoster {...roster} />
				</div>
			)}
		</>
	);
}

export function MemberRail({
	id,
	...roster
}: MemberRosterProps & { id: string }) {
	if (roster.state.members.length === 0) {
		return null;
	}
	return (
		<aside
			id={id}
			className="member-rail"
			role="dialog"
			aria-label={t("成员", "Members")}
		>
			<div className="member-rail-drag" aria-hidden="true" />
			<div className="member-roster">
				<MemberRoster {...roster} />
			</div>
		</aside>
	);
}
