import type { Member } from "@pupa/contract/events.ts";
import type { DeliveryId } from "@pupa/contract/ids.ts";
import type { AgentReadinessList } from "@pupa/contract/web-api.ts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type AgentReadiness, readinessOf } from "./agent-readiness.ts";
import { api } from "./api.ts";
import { pollWhileVisible } from "./visibility.ts";

const nobody: AgentReadinessList = { blocked: [] };

export const useAgentReadiness = (
	deliveryId: DeliveryId,
	members: readonly Member[],
): AgentReadiness => {
	const [list, setList] = useState(nobody);
	const asked = useRef(0);
	const answered = useRef(0);

	const refresh = useCallback(async () => {
		asked.current += 1;
		const ask = asked.current;
		const result = await api.agentReadiness(deliveryId);
		if (ask < answered.current || !result.ok) return;
		answered.current = ask;
		const next = result.value;
		setList((current) =>
			JSON.stringify(current) === JSON.stringify(next) ? current : next,
		);
	}, [deliveryId]);

	useEffect(() => pollWhileVisible(refresh), [refresh]);

	return useMemo(() => readinessOf(list, members), [list, members]);
};
