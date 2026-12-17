import type { Member } from "@pupa/contract/events.ts";
import type {
	CheckId,
	DeliveryId,
	MemberId,
	RunId,
} from "@pupa/contract/ids.ts";
import type { RoomCheck, Run } from "@pupa/contract/room.ts";
import { useState } from "react";
import { api, type ClientError, errorText } from "../../api.ts";
import { duration } from "../../format.ts";
import { Time } from "../../Time.tsx";
import { FormError } from "../accounts/index.ts";

// What the room saw when it ran this check in the agent's workspace. A
// failing check is red and stops nothing: the delivery goes on, and the agent
// gets one run to fix it.
function CheckResult({
	check,
	runs,
}: {
	check: RoomCheck;
	runs: ReadonlyMap<RunId, Run>;
}) {
	const last = check.lastRun;
	if (check.decision?.agreed !== true || last === undefined) return null;
	const passed = last.status === "passed";
	const took = duration(last.durationMs);
	// What the room will actually do next, read from its runs: a repair that
	// is still queued or running, a repair that already failed, or neither.
	const repairing = [...runs.values()].some(
		(run) => run.repair === true && run.status.kind !== "finished",
	);
	const afterRepair = runs.get(last.runId)?.repair === true;
	const note = repairing
		? " · 不影响交付，Agent 正在再修一次"
		: afterRepair
			? " · 不影响交付，这次没修好"
			: " · 不影响交付";
	return (
		<div className={passed ? "check-result" : "check-result check-result-red"}>
			<p className="check-result-line">
				{passed
					? `上次运行通过 · ${took}`
					: `上次运行没通过，退出码 ${String(last.exitCode ?? "无")} · ${took}`}
				{passed ? null : note}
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
	runs,
}: {
	deliveryId: DeliveryId;
	at: string;
	checks: readonly RoomCheck[];
	memberById: ReadonlyMap<MemberId, Member>;
	runs: ReadonlyMap<RunId, Run>;
}) {
	const [pending, setPending] = useState<CheckId | null>(null);
	const [failure, setFailure] = useState<ClientError | null>(null);
	const first = checks[0];
	if (first === undefined) return null;
	const who = memberById.get(first.proposedBy)?.displayName ?? "未知成员";
	async function decide(checkId: CheckId, agreed: boolean) {
		setPending(checkId);
		setFailure(null);
		// Agreeing here authorizes the run: this page says what that means.
		const result = await api.decideCheck(deliveryId, checkId, {
			agreed,
			authorizesRun: agreed,
		});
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
								<>
									<p className="check-note">
										采用后每轮都在服务器上跑这条命令。
									</p>
									<p className="check-note">失败不挡交付，只多给一次修复。</p>
									<div className="check-actions">
										<button
											type="button"
											className="button button-small"
											aria-label={`采用验收标准：${check.title}`}
											data-check-id={check.id}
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
								</>
							) : (
								<>
									<p className="check-state">
										{decision.agreed ? "已采用" : "未采用"} · 由{" "}
										<bdi>{decider}</bdi> 决定
									</p>
									{decision.agreed && decision.authorizesRun !== true ? (
										<div className="check-actions">
											<p className="check-note">这条还不会自动运行。</p>
											<button
												type="button"
												className="button button-small"
												aria-label={`允许在服务器上运行：${check.title}`}
												disabled={pending === check.id}
												onClick={() => void decide(check.id, true)}
											>
												允许运行
											</button>
										</div>
									) : null}
								</>
							)}
							<CheckResult check={check} runs={runs} />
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
