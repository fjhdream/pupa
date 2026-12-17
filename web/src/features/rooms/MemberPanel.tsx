import type {
	AgentHost,
	AgentMember,
	HumanMember,
} from "@pupa/contract/events.ts";
import type { DeliveryId, MemberId } from "@pupa/contract/ids.ts";
import {
	type RoomState,
	type RoomWorkspaceState,
	workspaceOfMember,
} from "@pupa/contract/room.ts";
import type { SyncDirection, SyncMode } from "@pupa/contract/workspaces.ts";
import {
	type ReactNode,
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
	AgentIcon,
	BotPlusIcon,
	ChevronIcon,
	DownloadIcon,
	FolderIcon,
	LaptopIcon,
	LayersIcon,
	ModelIcon,
	ServerIcon,
	Spinner,
	UploadIcon,
	UserPlusIcon,
} from "../../icons.tsx";
import {
	agentBlockLabels,
	hostLabel,
	modelLabel,
	runnerLabels,
	workspaceBackingLabel,
} from "../../labels.ts";
import type { AgentBlock, BlockedAgents } from "../../readiness.ts";
import { ThinkingMark } from "../../ThinkingControls.tsx";
import {
	defaultWorkspaceOpen,
	formatLastSynced,
	hasWorkspaceSyncError,
	workspaceStatus,
	workspaceSyncFault,
} from "./workspace-view.ts";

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

interface MemberRosterProps {
	deliveryId: DeliveryId;
	state: RoomState;
	blocked: BlockedAgents;
	selfId: MemberId | undefined;
	inviteNote: string | null;
}

const hostIcons = {
	server: <ServerIcon />,
	machine: <LaptopIcon />,
} satisfies Record<AgentHost["kind"], ReactNode>;

interface WorkspaceFeedback {
	tone: "ok" | "error";
	text: string;
	error?: ClientError;
}

function HumanRow({ person, isMe }: { person: HumanMember; isMe: boolean }) {
	return (
		<li className="member-row">
			<Avatar member={person} />
			<div className="member-row-name">
				<span title={person.displayName}>{person.displayName}</span>
				<span className="sr-only">真人</span>
				{isMe && <span className="member-row-me">（你）</span>}
				{person.role === "owner" && (
					<span className="badge badge-owner">所有者</span>
				)}
			</div>
			<span className="member-row-handle">@{person.handle}</span>
		</li>
	);
}

function AgentRow({
	deliveryId,
	agent,
	workspace,
	block,
}: {
	deliveryId: DeliveryId;
	agent: AgentMember;
	workspace: RoomWorkspaceState | undefined;
	block: AgentBlock | undefined;
}) {
	const controlsId = useId();
	const toggleRef = useRef<HTMLButtonElement>(null);
	const [savingMode, setSavingMode] = useState(false);
	const [syncing, setSyncing] = useState<"pull" | "push" | null>(null);
	const [feedback, setFeedback] = useState<WorkspaceFeedback | null>(null);
	const [manualOpen, setManualOpen] = useState<boolean | null>(null);
	const [prevServerError, setPrevServerError] = useState<string | null>(
		workspace?.lastSyncError ?? null,
	);
	const [prevSyncMode, setPrevSyncMode] = useState<SyncMode | undefined>(
		workspace?.syncMode,
	);
	const [prevSyncedAt, setPrevSyncedAt] = useState<string | null>(
		workspace?.lastSyncedAt ?? null,
	);
	const clearTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
		undefined,
	);

	useEffect(() => {
		return () => clearTimeout(clearTimer.current);
	}, []);

	const serverError = workspace?.lastSyncError ?? null;
	if (serverError !== prevServerError) {
		setPrevServerError(serverError);
		if (serverError !== null) {
			setManualOpen(null);
		}
	}

	const syncMode = workspace?.syncMode;
	if (syncMode !== prevSyncMode) {
		setPrevSyncMode(syncMode);
		if (syncMode === "auto") {
			setManualOpen(null);
		}
	}

	const syncedAt = workspace?.lastSyncedAt ?? null;
	if (syncedAt !== prevSyncedAt) {
		setPrevSyncedAt(syncedAt);
		if (
			syncedAt !== null &&
			serverError === null &&
			feedback?.tone === "error"
		) {
			setFeedback(null);
		}
	}

	const localError = feedback?.tone === "error" ? feedback.text : null;
	const status =
		workspace === undefined
			? undefined
			: workspaceStatus(workspace, localError);
	const expanded =
		status !== undefined && (manualOpen ?? defaultWorkspaceOpen(status));

	function showStatus(next: WorkspaceFeedback) {
		clearTimeout(clearTimer.current);
		setFeedback(next);
		if (next.tone === "ok") {
			clearTimer.current = setTimeout(
				() => setFeedback(null),
				feedbackTimeoutMs,
			);
		}
	}

	function showError(error: ClientError) {
		showStatus({ tone: "error", text: errorText(error), error });
	}

	async function setMode(nextMode: SyncMode) {
		if (
			workspace === undefined ||
			savingMode ||
			workspace.syncMode === nextMode
		) {
			return;
		}
		setSavingMode(true);
		setFeedback(null);
		const result = await api.updateWorkspacePolicy(deliveryId, workspace.id, {
			syncMode: nextMode,
		});
		setSavingMode(false);
		if (!result.ok) {
			showError(result.error);
			return;
		}
		if (nextMode === "auto" && workspace.lastSyncError === null) {
			setManualOpen(null);
			toggleRef.current?.focus();
		}
	}

	async function sync(direction: Extract<SyncDirection, "pull" | "push">) {
		if (workspace === undefined || syncing !== null) {
			return;
		}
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
		showStatus({
			tone: "ok",
			text: result.value.status === "completed" ? `已${verb}` : `已请求${verb}`,
		});
	}

	const syncedTitle =
		workspace === undefined || workspace.lastSyncedAt === null
			? "尚未同步"
			: `上次同步：${fullTimestamp(workspace.lastSyncedAt)}`;

	return (
		<li
			className={
				workspace !== undefined ? "member-row member-row-agent" : "member-row"
			}
		>
			<Avatar member={agent} />
			<div className="member-row-name">
				<span title={agent.displayName}>{agent.displayName}</span>
				<span
					className="member-row-kind"
					role="img"
					aria-label="Agent"
					title="Agent"
				>
					<AgentIcon />
				</span>
				{(block !== undefined || status?.kind === "error") && (
					<span className="member-row-badges">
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
						{status?.kind === "error" && (
							<span className="badge badge-sync-error">同步异常</span>
						)}
					</span>
				)}
			</div>
			<span className="member-row-handle">
				<span>@{agent.handle}</span>　{runnerLabels[agent.agent.runner]}
			</span>
			{workspace !== undefined && (
				<button
					ref={toggleRef}
					type="button"
					className="workspace-toggle"
					aria-expanded={expanded}
					aria-controls={controlsId}
					aria-label={`工作区与同步（${agent.displayName}）`}
					title="工作区与同步"
					onClick={() => setManualOpen(!expanded)}
				>
					<ChevronIcon />
				</button>
			)}
			<div className="member-row-detail">
				<span className="member-row-fact">
					{hostIcons[agent.agent.host.kind]}
					<span className="sr-only">运行位置：</span>
					{hostLabel(agent.agent.host)}
				</span>
				<div className="member-row-meta">
					<span className="member-row-fact">
						<ModelIcon />
						<span className="sr-only">模型：</span>
						{modelLabel(agent.agent.runner, agent.agent.model)}
					</span>
					<ThinkingMark
						runner={agent.agent.runner}
						model={agent.agent.model}
						thinking={agent.agent.thinking}
					/>
				</div>
				{workspace !== undefined &&
					(workspace.backing.kind === "host-mount" ||
						(!expanded &&
							workspace.syncMode === "manual" &&
							status?.kind !== "error")) && (
						<div className="member-row-meta">
							{workspace.backing.kind === "host-mount" && (
								<span className="member-row-workspace">
									<FolderIcon />
									<span>{workspaceBackingLabel(workspace.backing)}</span>
								</span>
							)}
							{!expanded &&
								workspace.syncMode === "manual" &&
								status?.kind !== "error" && (
									<span className="member-row-sync-mode">手动同步</span>
								)}
						</div>
					)}
			</div>
			{workspace !== undefined && status !== undefined && expanded && (
				<div
					id={controlsId}
					className="agent-workspace"
					data-state={status.kind}
					title={syncedTitle}
				>
					<div className="agent-workspace-info">
						{workspace.backing.kind === "remote-desk" && (
							<>
								<span className="workspace-backing-badge">
									<LayersIcon />
									<span>{workspaceBackingLabel(workspace.backing)}</span>
								</span>
								<span className="workspace-meta-sep" aria-hidden="true">
									·
								</span>
							</>
						)}
						<span className="workspace-mode-label">
							{workspace.syncMode === "auto" ? "自动同步" : "手动同步"}
						</span>
						<span className="workspace-meta-sep" aria-hidden="true">
							·
						</span>
						<span className="workspace-synced-at">
							{formatLastSynced(workspace.lastSyncedAt)}
						</span>
					</div>
					{status.kind === "error" && (
						<p className="workspace-feedback" data-tone="error">
							<span role="alert">{status.message}</span>
							<CopyDiagnosticsAction
								clientError={
									feedback?.tone === "error" ? feedback.error : undefined
								}
								fault={
									feedback?.tone === "error" && feedback.error !== undefined
										? undefined
										: workspaceSyncFault(status.message)
								}
								primarySlice="workspaces"
								uiMessageShown={status.message}
								causal={{ deliveryId, workspaceId: workspace.id }}
							/>
						</p>
					)}
					<div className="agent-workspace-controls">
						<button
							type="button"
							className="workspace-action-btn"
							aria-disabled={syncing !== null}
							onClick={() => void sync("pull")}
						>
							{syncing === "pull" ? <Spinner /> : <DownloadIcon />}
							<span>拉取</span>
						</button>
						<button
							type="button"
							className="workspace-action-btn"
							aria-disabled={syncing !== null}
							onClick={() => void sync("push")}
						>
							{syncing === "push" ? <Spinner /> : <UploadIcon />}
							<span>推送</span>
						</button>
						<button
							type="button"
							className="workspace-mode-link"
							aria-disabled={savingMode}
							onClick={() =>
								void setMode(workspace.syncMode === "auto" ? "manual" : "auto")
							}
						>
							{workspace.syncMode === "auto" ? "改为手动" : "恢复自动"}
						</button>
					</div>
					{feedback?.tone === "ok" && status.kind !== "error" && (
						<p className="workspace-feedback" data-tone="ok">
							<span role="status">{feedback.text}</span>
						</p>
					)}
				</div>
			)}
		</li>
	);
}

function MemberRoster({
	deliveryId,
	state,
	blocked,
	selfId,
	inviteNote,
}: MemberRosterProps) {
	return (
		<>
			{inviteNote !== null && <p className="member-note">{inviteNote}</p>}
			{state.members.some((member) => member.kind === "agent") && (
				<p className="member-legend" aria-hidden="true">
					<AgentIcon />
					表示 Agent，其余为真人
				</p>
			)}
			<ul className="member-list" aria-label="成员">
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
						/>
					),
				)}
			</ul>
		</>
	);
}

export function useMemberRail() {
	const wide = useSyncExternalStore(subscribeToRail, railMatches, () => false);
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
}) {
	const panelId = useId();
	const compact = useSyncExternalStore(
		subscribeToCompact,
		compactMatches,
		() => false,
	);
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
				aria-label={
					syncAlert
						? `成员（${state.members.length}，工作区同步异常）`
						: `成员（${state.members.length}）`
				}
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
				{syncAlert && <span className="member-alert-dot" aria-hidden="true" />}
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
}

export function MemberRail({
	id,
	deliveryId,
	state,
	blocked,
	selfId,
	inviteNote,
}: MemberRosterProps & { id: string }) {
	if (state.members.length === 0) {
		return null;
	}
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
}
