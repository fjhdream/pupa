import type { Member } from "@pupa/contract/events.ts";
import type { DeliveryId } from "@pupa/contract/ids.ts";
import type { AgentReadinessList } from "@pupa/contract/web-api.ts";
import { useCallback, useEffect, useMemo, useState } from "react";
import { type AgentReadiness, readinessOf } from "./agent-readiness.ts";
import { api } from "./api.ts";
import { requestOrder } from "./request-order.ts";
import { pollWhileVisible } from "./visibility.ts";

const nobody: AgentReadinessList = { blocked: [] };

export const useAgentReadiness = (
	deliveryId: DeliveryId,
	members: readonly Member[],
): AgentReadiness => {
	const [list, setList] = useState(nobody);
	const [ask] = useState(requestOrder);

	const refresh = useCallback(async () => {
		const turn = ask();
		const result = await api.agentReadiness(deliveryId);
		if (!result.ok || !turn.settle()) return;
		const next = result.value;
		setList((current) =>
			JSON.stringify(current) === JSON.stringify(next) ? current : next,
		);
	}, [ask, deliveryId]);

	useEffect(() => pollWhileVisible(refresh), [refresh]);

	return useMemo(() => readinessOf(list, members), [list, members]);
};
