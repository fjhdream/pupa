import type {
	AgentHost,
	AgentMember,
	HumanMember,
	Member,
} from "@pupa/contract/events.ts";
import type { DeliveryId, MemberId } from "@pupa/contract/ids.ts";
import {
	type RoomState,
	type RoomWorkspaceState,
	workspaceOfMember,
} from "@pupa/contract/room.ts";
import type { SyncDirection, SyncMode } from "@pupa/contract/workspaces.ts";
import {
	useEffect,
	useId,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { Avatar } from "../../Avatar.tsx";
import { api, type ClientError, errorText } from "../../api.ts";
import { usePanelEscape } from "../../Dialog.tsx";
import { CopyDiagnosticsAction } from "../../diagnostics/index.ts";
import { fullTimestamp } from "../../format.ts";
import {
	BotPlusIcon,
	DownloadIcon,
	FolderIcon,
	LaptopIcon,
	LayersIcon,
	PencilIcon,
	RefreshIcon,
	ServerIcon,
	Spinner,
	UploadIcon,
	UserPlusIcon,
} from "../../icons.tsx";
import {
	agentBlockLabels,
	hostLabel,
	modelLabel,
	workspaceBackingLabel,
} from "../../labels.ts";
import type { AgentBlock, BlockedAgents } from "../../readiness.ts";
import { ThinkingMark } from "../../ThinkingControls.tsx";

const stackSize = 4;
const memberRailQuery = "(min-width: 1100px)";
const compactQuery = "(max-width: 650px)";
const feedbackTimeoutMs = 3500;

const subscribeTo = (query: string) => (onChange: () => void) => {
	const media = window.matchMedia(query);
	media.addEventListener("change", onChange);
	return () => media.removeEventListener("change", onChange);
};

const subscribeToRail = subscribeTo(memberRailQuery);
const subscribeToCompact = subscribeTo(compactQuery);
function compactMatches() {
	return window.matchMedia(compactQuery).matches;
}
const railMatches = () => window.matchMedia(memberRailQuery).matches;

type MemberRosterProps = {
	deliveryId: DeliveryId;
	state: RoomState;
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

type WorkspaceFeedback = {
	tone: "ok" | "error";
	text: string;
	error?: ClientError;
};

const AgentWorkspaceControls = ({
	deliveryId,
	workspace,
}: {
	deliveryId: DeliveryId;
	workspace: RoomWorkspaceState;
}) => {
	const [savingMode, setSavingMode] = useState(false);
	const [syncing, setSyncing] = useState<"pull" | "push" | null>(null);
	const [feedback, setFeedback] = useState<WorkspaceFeedback | null>(null);
	const clearTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
		undefined,
	);

	useEffect(() => {
		return () => clearTimeout(clearTimer.current);
	}, []);

	const showStatus = (next: WorkspaceFeedback) => {
		clearTimeout(clearTimer.current);
		setFeedback(next);
		if (next.tone === "ok") {
			clearTimer.current = setTimeout(
				() => setFeedback(null),
				feedbackTimeoutMs,
			);
		}
	};

	const showError = (error: ClientError) =>
		showStatus({ tone: "error", text: errorText(error), error });

	const setMode = async (syncMode: SyncMode) => {
		if (savingMode || workspace.syncMode === syncMode) return;
		setSavingMode(true);
		setFeedback(null);
		const result = await api.updateWorkspacePolicy(deliveryId, workspace.id, {
			syncMode,
		});
		setSavingMode(false);
		if (!result.ok) showError(result.error);
	};

	const sync = async (direction: Extract<SyncDirection, "pull" | "push">) => {
		if (syncing !== null) return;
		setSyncing(direction);
		setFeedback(null);
		const result = await api.syncWorkspace(deliveryId, workspace.id, {
			direction,
		});
		setSyncing(null);
		if (!result.ok) {
			showError(result.error);
			return;
		}
		const verb = direction === "pull" ? "拉取" : "推送";
		const rev =
			result.value.remoteRevision === undefined
				? ""
				: ` · r${result.value.remoteRevision}`;
		showStatus({
			tone: "ok",
			text:
				result.value.status === "completed"
					? `已${verb}${rev}`
					: `已请求${verb}`,
		});
	};

	const syncedTitle =
		workspace.lastSyncedAt === null
			? "尚未同步"
			: `上次同步：${fullTimestamp(workspace.lastSyncedAt)}`;

	return (
		<div className="agent-workspace" title={syncedTitle}>
			<div className="agent-workspace-info">
				<span className="workspace-backing-badge">
					{workspace.backing.kind === "remote-desk" ? (
						<LayersIcon />
					) : (
						<FolderIcon />
					)}
					<span>{workspaceBackingLabel(workspace.backing)}</span>
				</span>
				{workspace.backing.kind === "remote-desk" && (
					<span className="workspace-rev">r{workspace.remoteRevision}</span>
				)}
			</div>
			<div className="agent-workspace-controls">
				<fieldset className="workspace-mode-toggle">
					<legend className="sr-only">同步模式</legend>
					{(["auto", "manual"] as const).map((mode) => {
						const label = mode === "auto" ? "自动同步" : "手动同步";
						return (
							<button
								key={mode}
								type="button"
								className="workspace-mode-btn"
								aria-pressed={workspace.syncMode === mode}
								aria-label={label}
								title={label}
								disabled={savingMode}
								onClick={() => void setMode(mode)}
							>
								{mode === "auto" ? <RefreshIcon /> : <PencilIcon />}
							</button>
						);
					})}
				</fieldset>
				<button
					type="button"
					className="workspace-sync-btn"
					aria-label="拉取"
					title="拉取"
					disabled={syncing !== null}
					onClick={() => void sync("pull")}
				>
					{syncing === "pull" ? <Spinner /> : <DownloadIcon />}
				</button>
				<button
					type="button"
					className="workspace-sync-btn"
					aria-label="推送"
					title="推送"
					disabled={syncing !== null}
					onClick={() => void sync("push")}
				>
					{syncing === "push" ? <Spinner /> : <UploadIcon />}
				</button>
			</div>
			{feedback !== null && (
				<p className="workspace-feedback" data-tone={feedback.tone}>
					<span role={feedback.tone === "error" ? "alert" : "status"}>
						{feedback.text}
					</span>
					<CopyDiagnosticsAction
						clientError={feedback.error}
						primarySlice="workspaces"
						uiMessageShown={feedback.text}
						causal={{ deliveryId, workspaceId: workspace.id }}
					/>
				</p>
			)}
		</div>
	);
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
	deliveryId,
	agent,
	workspace,
	block,
}: {
	deliveryId: DeliveryId;
	agent: AgentMember;
	workspace: RoomWorkspaceState | undefined;
	block: AgentBlock | undefined;
}) => (
	<li className="member-row member-row-agent">
		<div className="member-row-main">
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
		</div>
		{workspace !== undefined && (
			<AgentWorkspaceControls deliveryId={deliveryId} workspace={workspace} />
		)}
	</li>
);

const MemberRoster = ({
	deliveryId,
	state,
	blocked,
	selfId,
	inviteNote,
}: MemberRosterProps) => {
	const people = state.members.filter(isHuman);
	const agents = state.members.filter(isAgent);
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
							deliveryId={deliveryId}
							agent={agent}
							workspace={workspaceOfMember(state, agent.id)}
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
};

export const MemberPanel = ({
	deliveryId,
	state,
	blocked,
	selfId,
	inviteNote,
	wide,
	open,
	railId,
	onToggle,
	onInvite,
	onAddAgent,
}: MemberRosterProps & {
	wide: boolean;
	open: boolean;
	railId: string;
	onToggle: () => void;
	onInvite: (() => void) | undefined;
	onAddAgent: () => void;
}) => {
	const panelId = useId();
	const compact = useSyncExternalStore(
		subscribeToCompact,
		compactMatches,
		() => false,
	);
	const trigger = useRef<HTMLButtonElement>(null);
	if (state.members.length === 0) return null;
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
					邀请成员
				</button>
			)}
			<button
				type="button"
				className="button room-action"
				onClick={() => launch(onAddAgent)}
			>
				<BotPlusIcon />
				添加 Agent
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
				aria-label={`成员（${state.members.length}）`}
				onClick={wide ? onToggle : undefined}
			>
				<span className="member-stack" aria-hidden="true">
					{state.members.slice(0, stackSize).map((member) => (
						<Avatar key={member.id} member={member} />
					))}
				</span>
				<span className="member-count" aria-hidden="true">
					{compact && "成员 "}
					{state.members.length}
				</span>
			</button>
			{!compact && actions}
			{!wide && (
				<div
					id={panelId}
					popover="auto"
					className="popover member-panel"
					role="dialog"
					aria-label="成员"
				>
					{compact && <div className="member-actions">{actions}</div>}
					<MemberRoster
						deliveryId={deliveryId}
						state={state}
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
	deliveryId,
	state,
	blocked,
	selfId,
	inviteNote,
}: MemberRosterProps & { id: string }) => {
	if (state.members.length === 0) return null;
	return (
		<aside id={id} className="member-rail" role="dialog" aria-label="成员">
			<div className="member-rail-drag" aria-hidden="true" />
			<div className="member-roster">
				<MemberRoster
					deliveryId={deliveryId}
					state={state}
					blocked={blocked}
					selfId={selfId}
					inviteNote={inviteNote}
				/>
			</div>
		</aside>
	);
};
