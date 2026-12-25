import type { Machine } from "@pupa/contract/web-api.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type ClientError } from "../../api.ts";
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

export const useMachines = () => {
	const [machines, setMachines] = useState<MachinesState>({ kind: "loading" });
	const asked = useRef(0);
	const answered = useRef(0);

	const refresh = useCallback(async () => {
		asked.current += 1;
		const ask = asked.current;
		const result = await api.machines();
		if (ask < answered.current) return;
		answered.current = ask;
		setMachines((current) => {
			if (result.ok) {
				return {
					kind: "ready",
					machines: result.value.machines,
					recovered:
						current.kind === "failed" ||
						(current.kind === "ready" && !!current.refreshError),
				};
			}
			return current.kind === "ready"
				? { ...current, refreshError: result.error, recovered: false }
				: { kind: "failed", error: result.error };
		});
	}, []);

	useEffect(() => pollWhileVisible(refresh), [refresh]);

	return { machines, refresh };
};
