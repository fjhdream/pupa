import type { DeliveryId, MemberId } from "@pupa/contract/ids.ts";
import type { AgentReadinessList } from "@pupa/contract/web-api.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api.ts";
import { blockedText } from "./labels.ts";
import { pollWhileVisible } from "./visibility.ts";

export type AgentBlock = Omit<
	AgentReadinessList["blocked"][number],
	"memberId"
>;

export type BlockedAgents = ReadonlyMap<MemberId, AgentBlock>;

export const useBlockedAgents = (deliveryId: DeliveryId) => {
	const [blocked, setBlocked] = useState<BlockedAgents>(() => new Map());
	const asked = useRef(0);
	const answered = useRef(0);

	const refresh = useCallback(async () => {
		asked.current += 1;
		const ask = asked.current;
		const result = await api.agentReadiness(deliveryId);
		if (ask < answered.current || !result.ok) return;
		answered.current = ask;
		const entries = result.value.blocked;
		setBlocked((current) => {
			if (
				current.size === entries.length &&
				entries.every((entry) => {
					const previous = current.get(entry.memberId);
					return (
						previous?.state === entry.state &&
						previous.hint === blockedText(entry)
					);
				})
			)
				return current;
			return new Map(
				entries.map((entry) => [
					entry.memberId,
					{
						...entry,
						get hint() {
							return blockedText(entry);
						},
					},
				]),
			);
		});
	}, [deliveryId]);

	useEffect(() => pollWhileVisible(refresh), [refresh]);

	return blocked;
};
