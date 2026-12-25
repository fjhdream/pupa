import type { Member } from "@pupa/contract/events.ts";
import type { DeliveryId, MachineId, MemberId } from "@pupa/contract/ids.ts";
import type { Run } from "@pupa/contract/room.ts";
import { useState } from "react";
import { agentHostOf } from "../../agent-hosts.ts";
import { api, type ClientError, errorText } from "../../api.ts";
import { CopyDiagnosticsAction } from "../../diagnostics/index.ts";
import { t } from "../../i18n.ts";
import { failureSentence, inSandbox, retryWarning } from "../../labels.ts";

export function recoverable(run: Run) {
	if (run.status.kind !== "finished" || run.status.outcome.kind !== "failed") {
		return null;
	}
	const { failure } = run.status.outcome;
	if (
		failure.reason === "machine-disconnected" ||
		failure.reason === "machine-offline" ||
		failure.reason === "machine-revoked"
	) {
		return failure;
	}
	return null;
}

export function ReconnectButton({
	machineId,
	owns,
	onError,
}: {
	machineId: MachineId;
	owns: boolean;
	onError: (error: ClientError | null) => void;
}) {
	const [phase, setPhase] = useState<"idle" | "pending" | "accepted">("idle");
	async function reconnect() {
		if (phase === "pending") return;
		setPhase("pending");
		onError(null);
		const result = await api.reconnectMachine(machineId);
		setPhase(result.ok ? "accepted" : "idle");
		if (!result.ok) onError(result.error);
	}
	return (
		<>
			<button
				type="button"
				className="button button-small"
				title={
					owns
						? undefined
						: t(
								"只有这台电脑的主人能重试连接。",
								"Only the machine owner can reconnect.",
							)
				}
				disabled={!owns}
				aria-disabled={!owns || phase === "pending"}
				aria-busy={phase === "pending"}
				onClick={reconnect}
			>
				{phase === "pending"
					? t("正在请求重连…", "Requesting reconnect…")
					: t("重连机器", "Reconnect machine")}
			</button>
			{phase === "accepted" && (
				<span role="status">{t("已请求重连", "Reconnect requested")}</span>
			)}
		</>
	);
}

export function focusSummary(button: HTMLButtonElement) {
	button
		.closest(".run")
		?.querySelector<HTMLButtonElement>(":scope > .run-header .run-toggle")
		?.focus({ preventScroll: true });
}

export function RecoveryActions({
	deliveryId,
	run,
	memberById,
	owns,
	blockedHint,
}: {
	deliveryId: DeliveryId;
	run: Run;
	memberById: ReadonlyMap<MemberId, Member>;
	owns: boolean;
	blockedHint: string | null;
}) {
	const failure = recoverable(run);
	const host = agentHostOf(memberById, run.agentId);
	const machineId = host?.kind === "machine" ? host.machineId : null;
	const sandbox = inSandbox(host);
	const revoked = failure?.reason === "machine-revoked";
	const [error, setError] = useState<ClientError | null>(null);
	const [retrying, setRetrying] = useState<"idle" | "pending" | "syncing">(
		"idle",
	);
	if (failure === null || machineId === null) return null;
	async function retry() {
		if (retrying !== "idle") return;
		setRetrying("pending");
		setError(null);
		const result = await api.retryRun(deliveryId, run.id);
		setRetrying(result.ok ? "syncing" : "idle");
		if (!result.ok) setError(result.error);
	}
	const retryHint = revoked
		? failureSentence(failure, host)
		: (blockedHint ?? retryWarning());
	const notes =
		!revoked && !owns && !sandbox
			? [
					t(
						"只有这台电脑的主人能重试连接。",
						"Only the machine owner can reconnect.",
					),
					retryHint,
				]
			: [retryHint];
	return (
		<div className="run-recovery">
			{error !== null && (
				<span className="run-stop-error" role="alert">
					{errorText(error)}
					<CopyDiagnosticsAction
						clientError={error}
						causal={{ deliveryId, runId: run.id, machineId }}
					/>
				</span>
			)}
			{!revoked && !sandbox && (
				<ReconnectButton machineId={machineId} owns={owns} onError={setError} />
			)}
			<button
				type="button"
				className="button button-small"
				title={retryHint}
				disabled={revoked || blockedHint !== null || retrying !== "idle"}
				onClick={(event) => {
					focusSummary(event.currentTarget);
					void retry();
				}}
			>
				{retrying === "pending"
					? t("正在重新发起…", "Retrying…")
					: retrying === "syncing"
						? t("等待同步…", "Waiting for sync…")
						: t("重新发起这条任务", "Retry this task")}
			</button>
			{notes.map((note) => (
				<p key={note} className="run-recovery-note">
					{note}
				</p>
			))}
		</div>
	);
}
