import type {
	AgentHost,
	AgentMember,
	HumanMember,
} from "@pupa/contract/events.ts";
import type { DeliveryId, MemberId } from "@pupa/contract/ids.ts";
import type { Resting } from "@pupa/contract/programs.ts";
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
import type {
	AgentBlock,
	BlockedAgents,
	RestingAgents,
} from "../../agent-readiness.ts";
import { api, type ClientError, errorText } from "../../api.ts";
import { usePanelEscape } from "../../Dialog.tsx";
import { CopyDiagnosticsAction } from "../../diagnostics/index.ts";
import { fullTimestamp } from "../../format.ts";
import { t } from "../../i18n.ts";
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
	inSandbox,
	modelLabel,
	restingLabels,
	runnerLabels,
	workspaceBackingLabel,
} from "../../labels.ts";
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
	resting: RestingAgents;
	selfId: MemberId | undefined;
	inviteNote: string | null;
}

function hostIcon(host: AgentHost): ReactNode {
	return host.kind === "server" || inSandbox(host) ? (
		<ServerIcon />
	) : (
		<LaptopIcon />
	);
}

type WorkspaceFeedback =
	| { tone: "error"; error: ClientError }
	| { tone: "ok"; direction: "pull" | "push"; completed: boolean };

function syncResult({
	direction,
	completed,
}: Extract<WorkspaceFeedback, { tone: "ok" }>) {
	if (direction === "pull") {
		return completed
			? t("已拉取", "Pulled")
			: t("已请求拉取，等待同步", "Pull queued");
	}
	return completed
		? t("已推送", "Pushed")
		: t("已请求推送，等待同步", "Push queued");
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

function AgentRow({
	deliveryId,
	agent,
	workspace,
	block,
	resting,
}: {
	deliveryId: DeliveryId;
	agent: AgentMember;
	workspace: RoomWorkspaceState | undefined;
	block: AgentBlock | undefined;
	resting: Resting | undefined;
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
	const [queuedAt, setQueuedAt] = useState<RoomWorkspaceState>();
	// Even an identical sync error arrives as a new workspace snapshot.
	if (queuedAt && queuedAt !== workspace) {
		setQueuedAt(undefined);
		setFeedback(null);
	}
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
			setFeedback(null);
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
		if (syncedAt !== null && serverError === null) setFeedback(null);
	}

	const busy = syncing !== null || savingMode;
	const localError =
		feedback?.tone === "error" ? errorText(feedback.error) : null;
	const status =
		workspace === undefined
			? undefined
			: workspaceStatus(workspace, localError);
	const expanded =
		status !== undefined && (manualOpen ?? defaultWorkspaceOpen(status));

	function showStatus(next: WorkspaceFeedback) {
		clearTimeout(clearTimer.current);
		setFeedback(next);
		if (next.tone === "ok" && next.completed) {
			clearTimer.current = setTimeout(
				() => setFeedback(null),
				feedbackTimeoutMs,
			);
		}
	}

	function showError(error: ClientError) {
		showStatus({ tone: "error", error });
	}

	async function setMode(nextMode: SyncMode) {
		if (workspace === undefined || busy || workspace.syncMode === nextMode) {
			return;
		}
		setSavingMode(true);
		setQueuedAt(undefined);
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
		if (workspace === undefined || busy) {
			return;
		}
		setSyncing(direction);
		setQueuedAt(undefined);
		setFeedback(null);
		const result = await api.syncWorkspace(deliveryId, workspace.id, {
			direction,
		});
		setSyncing(null);
		if (!result.ok) {
			showError(result.error);
			return;
		}
		if (result.value.status === "queued") setQueuedAt(workspace);
		showStatus({
			tone: "ok",
			direction,
			completed: result.value.status === "completed",
		});
	}

	const syncedTitle =
		workspace === undefined || workspace.lastSyncedAt === null
			? t("尚未同步", "Never synced")
			: t(
					`上次同步：${fullTimestamp(workspace.lastSyncedAt)}`,
					`Last synced ${fullTimestamp(workspace.lastSyncedAt)}`,
				);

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
				{(block !== undefined ||
					resting !== undefined ||
					status?.kind === "error") && (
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
						{resting !== undefined && (
							<>
								<span
									className="badge badge-resting"
									title={restingLabels[resting].sentence}
								>
									{restingLabels[resting].label}
								</span>
								<span className="sr-only">
									{restingLabels[resting].sentence}
								</span>
							</>
						)}
						{status?.kind === "error" && (
							<span className="badge badge-sync-error">
								{t("同步异常", "Sync error")}
							</span>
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
					aria-label={t(
						`工作区与同步（${agent.displayName}）`,
						`Workspace and sync for ${agent.displayName}`,
					)}
					title={t("工作区与同步", "Workspace and sync")}
					onClick={() => setManualOpen(!expanded)}
				>
					<ChevronIcon />
				</button>
			)}
			<div className="member-row-detail">
				<span className="member-row-fact">
					{hostIcon(agent.agent.host)}
					<span className="sr-only">{t("运行位置：", "Run location · ")}</span>
					{hostLabel(agent.agent.host)}
				</span>
				<div className="member-row-meta">
					<span className="member-row-fact">
						<ModelIcon />
						<span className="sr-only">{t("模型：", "Model · ")}</span>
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
									<span className="member-row-sync-mode">
										{t("手动同步", "Manual sync")}
									</span>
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
							{workspace.syncMode === "auto"
								? t("自动同步", "Auto sync")
								: t("手动同步", "Manual sync")}
						</span>
						<span className="workspace-meta-sep" aria-hidden="true">
							·
						</span>
						<span className="workspace-synced-at">
							{formatLastSynced(workspace.lastSyncedAt)}
						</span>
					</div>
					{status.kind === "error" && !queuedAt && !syncing && (
						<p className="workspace-feedback" data-tone="error">
							<span role="alert">
								{!localError &&
									t(
										"同步失败，请检查工作区后重试。",
										"Sync failed. Check your workspace and try again. ",
									)}
								{status.message}
							</span>
							<CopyDiagnosticsAction
								clientError={
									feedback?.tone === "error" ? feedback.error : undefined
								}
								fault={
									feedback?.tone === "error"
										? undefined
										: workspaceSyncFault(status.message)
								}
								primarySlice="workspaces"
								uiMessageShown={status.message}
								causal={{ deliveryId, workspaceId: workspace.id }}
							/>
						</p>
					)}
					<p
						id={`${controlsId}-scope`}
						className="workspace-feedback"
						data-tone="info"
						data-copy="permission"
					>
						{workspace.backing.kind === "host-mount"
							? t(
									"拉取更新 inbox，推送会发布 outbox 中的文件。挂载目录本身不参与同步。",
									"Pull refreshes inbox. Push publishes outbox files. The mounted folder itself is not synced.",
								)
							: t(
									"拉取会用远程工作桌和交付文件更新本地内容，可能覆盖未推送的修改。推送会同步工作区并发布 outbox 文件。",
									"Pull updates the workspace and inbox from the remote desk and may overwrite local edits. Push syncs the workspace and publishes outbox files.",
								)}
					</p>
					<div className="agent-workspace-controls">
						<button
							type="button"
							className="workspace-action-btn"
							aria-disabled={busy}
							aria-busy={syncing === "pull"}
							aria-describedby={`${controlsId}-scope`}
							onClick={() => void sync("pull")}
						>
							{syncing === "pull" ? <Spinner /> : <DownloadIcon />}
							<span>{t("拉取", "Pull")}</span>
						</button>
						<button
							type="button"
							className="workspace-action-btn"
							aria-disabled={busy}
							aria-busy={syncing === "push"}
							aria-describedby={`${controlsId}-scope`}
							onClick={() => void sync("push")}
						>
							{syncing === "push" ? <Spinner /> : <UploadIcon />}
							<span>{t("推送", "Push")}</span>
						</button>
						<button
							type="button"
							className="workspace-mode-link"
							aria-disabled={busy}
							aria-busy={savingMode}
							onClick={() =>
								void setMode(workspace.syncMode === "auto" ? "manual" : "auto")
							}
						>
							{workspace.syncMode === "auto"
								? t("改为手动", "Switch to manual")
								: t("恢复自动", "Resume auto sync")}
						</button>
					</div>
					{busy && (
						<p className="workspace-feedback" data-tone="info" role="status">
							{savingMode
								? t("正在保存同步方式…", "Saving sync mode…")
								: syncing === "pull"
									? t("正在拉取…", "Pulling…")
									: t("正在推送…", "Pushing…")}
						</p>
					)}
					{feedback?.tone === "ok" && (
						<p
							className="workspace-feedback"
							data-tone={feedback.completed ? "ok" : "info"}
						>
							<span role="status">{syncResult(feedback)}</span>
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
					{t("表示 Agent，其余为真人", "This icon marks agents.")}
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
	resting,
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
								`成员（${state.members.length}，工作区同步异常）`,
								`Members (${state.members.length}, workspace sync error)`,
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
					<MemberRoster
						deliveryId={deliveryId}
						state={state}
						blocked={blocked}
						resting={resting}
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
	resting,
	selfId,
	inviteNote,
}: MemberRosterProps & { id: string }) {
	if (state.members.length === 0) {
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
				<MemberRoster
					deliveryId={deliveryId}
					state={state}
					blocked={blocked}
					resting={resting}
					selfId={selfId}
					inviteNote={inviteNote}
				/>
			</div>
		</aside>
	);
}
