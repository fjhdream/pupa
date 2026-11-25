import { useCallback, useEffect, useRef, useState } from "react";
import type { DeliveryId, MemberId } from "../shared/ids.ts";
import { api } from "./api.ts";

const pollMs = 2000;

export const useBlockedAgents = (deliveryId: DeliveryId) => {
	const [hints, setHints] = useState<ReadonlyMap<MemberId, string>>(new Map());
	const asked = useRef(0);
	const answered = useRef(0);

	const refresh = useCallback(async () => {
		asked.current += 1;
		const ask = asked.current;
		const result = await api.agentReadiness(deliveryId);
		if (ask < answered.current || !result.ok) return;
		answered.current = ask;
		setHints(
			new Map(
				result.value.blocked.map((agent) => [agent.memberId, agent.hint]),
			),
		);
	}, [deliveryId]);

	useEffect(() => {
		void refresh();
		const timer = setInterval(() => void refresh(), pollMs);
		return () => clearInterval(timer);
	}, [refresh]);

	return hints;
};
