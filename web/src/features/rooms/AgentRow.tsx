import type { AgentHost, AgentMember } from "@pupa/contract/events.ts";
import type { DeliveryId } from "@pupa/contract/ids.ts";
import type { Resting } from "@pupa/contract/programs.ts";
import type { RoomWorkspaceState } from "@pupa/contract/room.ts";
import { type ReactNode, useId, useRef, useState } from "react";
import { Avatar } from "../../Avatar.tsx";
import type { AgentBlock } from "../../agent-readiness.ts";
import { errorText } from "../../api.ts";
import { CopyDiagnosticsAction } from "../../diagnostics/index.ts";
import { fullTimestamp } from "../../format.ts";
import { t } from "../../i18n.ts";
import {
	AgentIcon,
	ChevronIcon,
	DownloadIcon,
	FolderIcon,
	LaptopIcon,
	LayersIcon,
	ModelIcon,
	ServerIcon,
	Spinner,
	UploadIcon,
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
	isBusy,
	useWorkspaceSync,
	type WorkspaceSync,
} from "./use-workspace-sync.ts";
import {
	defaultWorkspaceOpen,
	formatLastSynced,
	workspaceStatus,
	workspaceSyncFault,
} from "./workspace-view.ts";

function hostIcon(host: AgentHost): ReactNode {
	return host.kind === "server" || inSandbox(host) ? (
		<ServerIcon />
	) : (
		<LaptopIcon />
	);
}

function syncResult({
	direction,
	kind,
}: Extract<WorkspaceSync, { kind: "queued" | "done" }>) {
	if (direction === "pull") {
		return kind === "done"
			? t("已拉取", "Pulled")
			: t("拉取排队中", "Pull queued");
	}
	return kind === "done"
		? t("已推送", "Pushed")
		: t("推送排队中", "Push queued");
}

/** An agent in the member list, with the sync controls of its workspace. */
export function AgentRow({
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
	const { state: sync, ...requests } = useWorkspaceSync(deliveryId, workspace);
	const [manualOpen, setManualOpen] = useState<boolean | null>(null);
	const [seen, setSeen] = useState(workspace);
	if (workspace !== seen) {
		setSeen(workspace);
		const error = workspace?.lastSyncError ?? null;
		const failed = error !== null && error !== seen?.lastSyncError;
		const resumed = workspace?.syncMode === "auto" && seen?.syncMode !== "auto";
		if (failed || resumed) setManualOpen(null);
	}

	const busy = isBusy(sync);
	const syncing = sync.kind === "syncing" ? sync.direction : null;
	const localError = sync.kind === "failed" ? sync.error : null;
	const status =
		workspace === undefined
			? undefined
			: workspaceStatus(
					workspace,
					localError === null ? null : errorText(localError),
				);
	const expanded =
		status !== undefined && (manualOpen ?? defaultWorkspaceOpen(status));
	const manualNote =
		!expanded && workspace?.syncMode === "manual" && status?.kind !== "error";

	async function toggleMode(current: RoomWorkspaceState) {
		const nextMode = current.syncMode === "auto" ? "manual" : "auto";
		const saved = await requests.setMode(nextMode);
		if (saved && nextMode === "auto" && current.lastSyncError === null) {
			setManualOpen(null);
			toggleRef.current?.focus();
		}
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
				{(workspace?.backing.kind === "host-mount" || manualNote) && (
					<div className="member-row-meta">
						{workspace?.backing.kind === "host-mount" && (
							<span className="member-row-workspace">
								<FolderIcon />
								<span>{workspaceBackingLabel(workspace.backing)}</span>
							</span>
						)}
						{manualNote && (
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
					{status.kind === "error" && sync.kind !== "queued" && !syncing && (
						<p className="workspace-feedback" data-tone="error">
							<span role="alert">
								{!localError &&
									t(
										"同步失败，请检查工作区。",
										"Sync failed. Check your workspace. ",
									)}
								{status.message}
							</span>
							<CopyDiagnosticsAction
								clientError={localError}
								fault={
									localError === null
										? workspaceSyncFault(status.message)
										: undefined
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
									"拉取更新 inbox，推送发布 outbox，挂载目录不同步。",
									"Pull refreshes inbox. Push publishes outbox. The mounted folder isn’t synced.",
								)
							: t(
									"拉取可能覆盖未推送的修改，推送会同步工作区并发布 outbox。",
									"Pull may overwrite unpushed edits. Push syncs the workspace and publishes outbox.",
								)}
					</p>
					<div className="agent-workspace-controls">
						{(["pull", "push"] as const).map((direction) => (
							<button
								key={direction}
								type="button"
								className="workspace-action-btn"
								aria-disabled={busy}
								aria-busy={syncing === direction}
								aria-describedby={`${controlsId}-scope`}
								onClick={() => void requests.sync(direction)}
							>
								{syncing === direction ? (
									<Spinner />
								) : direction === "pull" ? (
									<DownloadIcon />
								) : (
									<UploadIcon />
								)}
								<span>
									{direction === "pull" ? t("拉取", "Pull") : t("推送", "Push")}
								</span>
							</button>
						))}
						<button
							type="button"
							className="workspace-mode-link"
							aria-disabled={busy}
							aria-busy={sync.kind === "saving"}
							onClick={() => void toggleMode(workspace)}
						>
							{workspace.syncMode === "auto"
								? t("改为手动", "Switch to manual")
								: t("恢复自动", "Resume auto")}
						</button>
					</div>
					{busy && (
						<p className="workspace-feedback" data-tone="info" role="status">
							{sync.kind === "saving"
								? t("保存中…", "Saving…")
								: syncing === "pull"
									? t("拉取中…", "Pulling…")
									: t("推送中…", "Pushing…")}
						</p>
					)}
					{(sync.kind === "queued" || sync.kind === "done") && (
						<p
							className="workspace-feedback"
							data-tone={sync.kind === "done" ? "ok" : "info"}
						>
							<span role="status">{syncResult(sync)}</span>
						</p>
					)}
				</div>
			)}
		</li>
	);
}
