import type { DeliveryId, MemberId } from "@pupa/contract/ids.ts";
import type { AgentReadinessList } from "@pupa/contract/web-api.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api.ts";
import { blockedText } from "./labels.ts";

const pollMs = 2000;

export type AgentBlock = Omit<
	AgentReadinessList["blocked"][number],
	"memberId"
>;

export type BlockedAgents = ReadonlyMap<MemberId, AgentBlock>;

export const useBlockedAgents = (deliveryId: DeliveryId) => {
	const [blocked, setBlocked] = useState<BlockedAgents>(new Map());
	const asked = useRef(0);
	const answered = useRef(0);

	const refresh = useCallback(async () => {
		asked.current += 1;
		const ask = asked.current;
		const result = await api.agentReadiness(deliveryId);
		if (ask < answered.current || !result.ok) return;
		answered.current = ask;
		setBlocked(
			new Map(
				result.value.blocked.map((entry) => [
					entry.memberId,
					{ state: entry.state, hint: blockedText(entry) },
				]),
			),
		);
	}, [deliveryId]);

	useEffect(() => {
		void refresh();
		const timer = setInterval(() => void refresh(), pollMs);
		return () => clearInterval(timer);
	}, [refresh]);

	return blocked;
};
