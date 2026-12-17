import type { Member } from "@pupa/contract/events.ts";
import type { CheckId, DeliveryId, MemberId } from "@pupa/contract/ids.ts";
import type { RoomCheck } from "@pupa/contract/room.ts";
import { useState } from "react";
import { api, type ClientError, errorText } from "../../api.ts";
import { Time } from "../../Time.tsx";
import { FormError } from "../accounts/index.ts";

// What the room saw when it ran this check in the agent's workspace. A
// failing check is red and stops nothing: the delivery goes on, and the agent
// gets one run to fix it.
function CheckResult({ check }: { check: RoomCheck }) {
	const last = check.lastRun;
	if (check.decision?.agreed !== true || last === undefined) return null;
	const passed = last.status === "passed";
	const seconds = Math.max(1, Math.round(last.durationMs / 1000));
	return (
		<div className={passed ? "check-result" : "check-result check-result-red"}>
			<p className="check-result-line">
				{passed
					? `上次运行通过，用时 ${seconds} 秒`
					: `上次运行没通过，退出码 ${String(last.exitCode ?? "无")}，用时 ${seconds} 秒`}
				{passed ? null : " · 不影响交付，Agent 会再修一次"}
			</p>
			{last.excerpt === "" ? null : (
				<details>
					<summary>命令输出</summary>
					<pre className="check-output">{last.excerpt}</pre>
				</details>
			)}
		</div>
	);
}

// What an agent proposed this delivery must satisfy. An agent writes the
// check; only a person in the room agrees to one, so the bar the work is
// judged by never comes from the work's own author.
export function CheckProposalRow({
	deliveryId,
	at,
	checks,
	memberById,
}: {
	deliveryId: DeliveryId;
	at: string;
	checks: readonly RoomCheck[];
	memberById: ReadonlyMap<MemberId, Member>;
}) {
	const [pending, setPending] = useState<CheckId | null>(null);
	const [failure, setFailure] = useState<ClientError | null>(null);
	const first = checks[0];
	if (first === undefined) return null;
	const who = memberById.get(first.proposedBy)?.displayName ?? "未知成员";
	async function decide(checkId: CheckId, agreed: boolean) {
		setPending(checkId);
		setFailure(null);
		const result = await api.decideCheck(deliveryId, checkId, { agreed });
		setPending(null);
		if (!result.ok) setFailure(result.error);
	}
	return (
		<section className="check-proposal" aria-label="验收标准">
			<p className="join">
				<span>
					<bdi>{who}</bdi> 提出 {checks.length}{" "}
					条验收标准，采用后这次交付按它们判断
				</span>
				<Time at={at} />
			</p>
			<ul>
				{checks.map((check) => {
					const decision = check.decision;
					const decider =
						decision === undefined
							? ""
							: (memberById.get(decision.by)?.displayName ?? "未知成员");
					return (
						<li key={check.id}>
							<p className="check-title">{check.title}</p>
							<p className="check-command">{check.command}</p>
							{decision === undefined ? (
								<div className="check-actions">
									<button
										type="button"
										className="button button-small"
										aria-label={`采用验收标准：${check.title}`}
										disabled={pending === check.id}
										onClick={() => void decide(check.id, true)}
									>
										采用
									</button>
									<button
										type="button"
										className="button button-small"
										aria-label={`不采用验收标准：${check.title}`}
										disabled={pending === check.id}
										onClick={() => void decide(check.id, false)}
									>
										不采用
									</button>
								</div>
							) : (
								<p className="check-state">
									{decision.agreed ? "已采用" : "未采用"} · 由{" "}
									<bdi>{decider}</bdi> 决定
								</p>
							)}
							<CheckResult check={check} />
						</li>
					);
				})}
			</ul>
			<FormError
				text={failure === null ? null : errorText(failure)}
				error={failure}
			/>
		</section>
	);
}
