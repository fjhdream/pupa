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
import { t } from "../../i18n.ts";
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
		? t(
				" · 不影响交付，Agent 正在再修一次",
				" · Delivery can continue. The agent is trying one repair.",
			)
		: afterRepair
			? t(
					" · 不影响交付，这次没修好",
					" · The repair failed. Delivery can continue.",
				)
			: t(" · 不影响交付", " · Delivery can continue");
	return (
		<div className={passed ? "check-result" : "check-result check-result-red"}>
			<p className="check-result-line">
				{passed
					? t(`上次运行通过 · ${took}`, `Last check passed · ${took}`)
					: t(
							`上次运行没通过，退出码 ${String(last.exitCode ?? "无")} · ${took}`,
							`Last check failed · Exit code ${last.exitCode ?? "N/A"} · ${took}`,
						)}
				{passed ? null : note}
			</p>
			{last.excerpt === "" ? null : (
				<details>
					<summary>{t("命令输出", "Command output")}</summary>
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
	const who =
		memberById.get(first.proposedBy)?.displayName ??
		t("未知成员", "Unknown member");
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
		<section
			className="check-proposal"
			aria-label={t("验收标准", "Acceptance checks")}
		>
			<p className="join">
				<span>
					<bdi>{who}</bdi>{" "}
					{t(
						`提出 ${checks.length} 条验收标准，采用后这次交付按它们判断`,
						`proposed ${checks.length} ${checks.length === 1 ? "check" : "checks"} for this delivery`,
					)}
				</span>
				<Time at={at} />
			</p>
			<ul>
				{checks.map((check) => {
					const decision = check.decision;
					const decider =
						decision === undefined
							? ""
							: (memberById.get(decision.by)?.displayName ??
								t("未知成员", "Unknown member"));
					return (
						<li key={check.id}>
							<p className="check-title">{check.title}</p>
							<p className="check-command">{check.command}</p>
							{decision === undefined ? (
								<>
									<p className="check-note" data-copy="permission">
										{t(
											"采用后每轮都在服务器上跑这条命令。",
											"Accepting this check runs the command on the server after every turn.",
										)}
									</p>
									<p className="check-note" data-copy="permission">
										{t(
											"失败不挡交付，只多给一次修复。",
											"A failed check allows one repair attempt and never blocks delivery.",
										)}
									</p>
									<div className="check-actions">
										<button
											type="button"
											className="button button-small"
											aria-label={t(
												`采用验收标准：${check.title}`,
												`Accept check · ${check.title}`,
											)}
											data-check-id={check.id}
											disabled={pending === check.id}
											onClick={() => void decide(check.id, true)}
										>
											{t("采用", "Accept")}
										</button>
										<button
											type="button"
											className="button button-small"
											aria-label={t(
												`不采用验收标准：${check.title}`,
												`Decline check · ${check.title}`,
											)}
											disabled={pending === check.id}
											onClick={() => void decide(check.id, false)}
										>
											{t("不采用", "Decline")}
										</button>
									</div>
								</>
							) : (
								<>
									<p className="check-state">
										{decision.agreed
											? t("已采用 · 由", "Accepted by ")
											: t("未采用 · 由", "Declined by ")}
										<bdi>{decider}</bdi>
										{t(" 决定", "")}
									</p>
									{decision.agreed && decision.authorizesRun !== true ? (
										<div className="check-actions">
											<p className="check-note">
												{t("这条还不会自动运行。", "Automatic checks are off.")}
											</p>
											<button
												type="button"
												className="button button-small"
												aria-label={t(
													`允许在服务器上运行：${check.title}`,
													`Allow the server to run · ${check.title}`,
												)}
												disabled={pending === check.id}
												onClick={() => void decide(check.id, true)}
											>
												{t("允许运行", "Allow execution")}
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
