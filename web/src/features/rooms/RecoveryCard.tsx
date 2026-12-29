import type { Member } from "@pupa/contract/events.ts";
import type { DeliveryId, MemberId } from "@pupa/contract/ids.ts";
import { imagesOf } from "@pupa/contract/images.ts";
import { useState } from "react";
import { machineHostOf } from "../../agent-hosts.ts";
import type { BlockedAgents } from "../../agent-readiness.ts";
import { api, type ClientError, errorText } from "../../api.ts";
import { t } from "../../i18n.ts";
import {
	failureSentence,
	hostLabel,
	inSandbox,
	memberDisplayName,
	retryWarning,
} from "../../labels.ts";
import { FormError } from "../accounts/index.ts";
import {
	type FeedEntry,
	headline,
	type MessageItem,
	runState,
} from "../runs/index.ts";
import { useMessage } from "./message-pages.ts";
import { ReconnectButton } from "./RunActions.tsx";

function RecoveryRequest({
	source,
	agent,
}: {
	source: MessageItem;
	agent: string;
}) {
	const { value, retry } = useMessage(source.message);
	if (value === undefined) {
		return <p role="status">{t("载入中…", "Loading…")}</p>;
	}
	if (value === null) {
		return (
			<button type="button" className="link-button" onClick={retry}>
				{t("载入失败，重试", "Retry loading")}
			</button>
		);
	}
	const files = imagesOf(value)
		.map((file) => file.name)
		.join(t("、", ", "));
	return (
		<details>
			<summary>
				{value.body.trim().split(/\r?\n/, 1)[0] ||
					files ||
					t("查看原请求", "View request")}
			</summary>
			<p>{agent}</p>
			{value.body && <p>{value.body}</p>}
			{files && <p>{files}</p>}
		</details>
	);
}

export function RecoveryCard({
	deliveryId,
	entry,
	owns,
	blocked,
	memberById,
}: {
	deliveryId: DeliveryId;
	entry: Extract<FeedEntry, { kind: "recovery" }>;
	owns: boolean;
	blocked: BlockedAgents;
	memberById: ReadonlyMap<MemberId, Member>;
}) {
	const [error, setError] = useState<ClientError | null>(null);
	const [retrying, setRetrying] = useState(false);
	const revoked = entry.cause === "revoked";
	const host = machineHostOf(memberById, entry.machineId);
	const sandbox = inSandbox(host);
	const machineName =
		host !== undefined && sandbox ? hostLabel(host) : entry.machineName;
	const pending = entry.requests.filter((request) => !request.followUp);
	const unavailable = pending.find(({ run }) => blocked.has(run.agentId));
	const blockedHint = unavailable && blocked.get(unavailable.run.agentId)?.hint;
	const sentence = revoked
		? failureSentence({ reason: "machine-revoked", machineName }, host)
		: retryWarning();
	async function retryAll() {
		if (retrying || revoked || blockedHint) return;
		setRetrying(true);
		setError(null);
		for (const { run } of pending) {
			const result = await api.retryRun(deliveryId, run.id);
			if (!result.ok) {
				setError(result.error);
				break;
			}
		}
		setRetrying(false);
	}
	return (
		<section
			className="recovery-card"
			tabIndex={-1}
			aria-label={t("无法恢复", "Recovery failed")}
		>
			<p>
				{t(
					`「${machineName}」有 ${entry.runIds.length} 条任务未恢复。`,
					`Couldn’t recover ${entry.runIds.length} ${entry.runIds.length === 1 ? "task" : "tasks"} on “${machineName}”.`,
				)}
			</p>
			{entry.requests.map(({ run, source, followUp }) => (
				<div key={run.id}>
					{source && (
						<RecoveryRequest
							source={source}
							agent={memberDisplayName(memberById, run.agentId)}
						/>
					)}
					{followUp && (
						<p className="recovery-result">
							{t("已重新发起 ·", "Retried ·")}{" "}
							{headline(runState(followUp.status), host)}
						</p>
					)}
				</div>
			))}
			{pending.length > 0 && (
				<>
					{!revoked && (
						<div className="run-recovery">
							{!sandbox && (
								<ReconnectButton
									machineId={entry.machineId}
									owns={owns}
									onError={setError}
								/>
							)}
							<button
								type="button"
								className="button button-small"
								title={sentence}
								disabled={retrying || blockedHint !== undefined}
								onClick={(event) => {
									event.currentTarget
										.closest<HTMLElement>(".recovery-card")
										?.focus({ preventScroll: true });
									void retryAll();
								}}
							>
								{t(
									`${retrying ? "发起中" : "重新发起"}本组（${pending.length} 条）`,
									`${retrying ? "Retrying" : "Retry"} group (${pending.length} ${pending.length === 1 ? "task" : "tasks"})`,
								)}
							</button>
						</div>
					)}
					<p>{sentence}</p>
					{!revoked && !owns && !sandbox && (
						<p>{t("仅机主可重连。", "Only the owner can reconnect.")}</p>
					)}
					{!revoked && blockedHint && <p>{blockedHint}</p>}
				</>
			)}
			<FormError
				text={error === null ? null : errorText(error)}
				error={error}
			/>
		</section>
	);
}
