import type { Machine } from "@pupa/contract/web-api.ts";
import { useCallback, useEffect, useState } from "react";
import { api, type ClientError } from "../../api.ts";
import { requestOrder } from "../../request-order.ts";
import { pollWhileVisible } from "../../visibility.ts";

export type MachinesState =
	| { kind: "loading" }
	| {
			kind: "ready";
			machines: readonly Machine[];
			refreshError?: ClientError;
			recovered?: boolean;
	  }
	| { kind: "failed"; error: ClientError };

/** The person's machines, read again every two seconds while `watching`. */
export const useMachines = (watching = true) => {
	const [machines, setMachines] = useState<MachinesState>({ kind: "loading" });
	const [ask] = useState(requestOrder);

	const refresh = useCallback(async () => {
		const turn = ask();
		const result = await api.machines();
		if (!turn.settle()) return;
		setMachines((current) => {
			if (result.ok) {
				const next: MachinesState = {
					kind: "ready",
					machines: result.value.machines,
					recovered:
						current.kind === "failed" ||
						(current.kind === "ready" && !!current.refreshError),
				};
				// An unchanged list keeps its identity, so a poll does not redraw the timeline.
				return JSON.stringify(current) === JSON.stringify(next)
					? current
					: next;
			}
			return current.kind === "ready"
				? { ...current, refreshError: result.error, recovered: false }
				: { kind: "failed", error: result.error };
		});
	}, [ask]);

	useEffect(
		() => (watching ? pollWhileVisible(refresh) : undefined),
		[watching, refresh],
	);

	return { machines, refresh };
};
