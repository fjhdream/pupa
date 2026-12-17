import type { Member } from "@pupa/contract/events.ts";
import type { CheckId, DeliveryId, MemberId } from "@pupa/contract/ids.ts";
import type { RoomCheck } from "@pupa/contract/room.ts";
import { useState } from "react";
import { api, type ClientError, errorText } from "../../api.ts";
import { Time } from "../../Time.tsx";
import { FormError } from "../accounts/index.ts";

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
