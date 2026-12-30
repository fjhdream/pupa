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
import { memberDisplayName } from "../../labels.ts";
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
		? t(" · 不影响交付，修复中", " · Delivery unaffected, repairing")
		: afterRepair
			? t(" · 不影响交付，修复失败", " · Delivery unaffected, repair failed")
			: t(" · 不影响交付", " · Delivery unaffected");
	return (
		<div className={passed ? "check-result" : "check-result check-result-red"}>
			<p className="check-result-line">
				{passed
					? t(`上次通过 · ${took}`, `Last check passed · ${took}`)
					: t(
							`上次未通过 · 退出码 ${String(last.exitCode ?? "无")} · ${took}`,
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
	const [requests, setRequests] = useState<
		ReadonlyMap<CheckId, "pending" | ClientError | null>
	>(new Map());
	const first = checks[0];
	if (first === undefined) return null;
	const who = memberDisplayName(memberById, first.proposedBy);
	async function decide(checkId: CheckId, agreed: boolean) {
		setRequests((current) => new Map(current).set(checkId, "pending"));
		// Agreeing here authorizes the run: this page says what that means.
		const result = await api.decideCheck(deliveryId, checkId, {
			agreed,
			authorizesRun: agreed,
		});
		setRequests((current) =>
			new Map(current).set(checkId, result.ok ? null : result.error),
		);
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
						`提出 ${checks.length} 条验收标准`,
						`proposed ${checks.length} ${checks.length === 1 ? "check" : "checks"}`,
					)}
				</span>
				<Time at={at} />
			</p>
			<ul>
				{checks.map((check) => {
					const decision = check.decision;
					const pending = requests.get(check.id) === "pending";
					const decider =
						decision === undefined
							? ""
							: memberDisplayName(memberById, decision.by);
					return (
						<li key={check.id}>
							<p className="check-title">{check.title}</p>
							<p className="check-command">{check.command}</p>
							{decision === undefined ? (
								<>
									<p className="check-note" data-copy="permission">
										{t(
											"采用后每轮在服务器上运行。失败仅修复一次，不影响交付。",
											"Once accepted, runs on the server after every turn. Failure allows one repair and never blocks delivery.",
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
											disabled={pending}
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
											disabled={pending}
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
											? t("已采用 · ", "Accepted by ")
											: t("未采用 · ", "Declined by ")}
										<bdi>{decider}</bdi>
									</p>
									{decision.agreed && decision.authorizesRun !== true ? (
										<div className="check-actions">
											<p className="check-note">
												{t("未开启自动运行。", "Automatic runs are off.")}
											</p>
											<button
												type="button"
												className="button button-small"
												aria-label={t(
													`允许在服务器上运行：${check.title}`,
													`Allow the server to run · ${check.title}`,
												)}
												disabled={pending}
												onClick={() => void decide(check.id, true)}
											>
												{t("允许运行", "Allow")}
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
			{[...requests].map(([checkId, request]) =>
				request === null || request === "pending" ? null : (
					<FormError key={checkId} text={errorText(request)} error={request} />
				),
			)}
		</section>
	);
}
