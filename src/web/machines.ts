import { useCallback, useEffect, useRef, useState } from "react";
import type { Machine } from "../../packages/contract/src/web-api.ts";
import { api, type ClientError } from "./api.ts";

export type MachinesState =
	| { kind: "loading" }
	| { kind: "ready"; machines: readonly Machine[] }
	| { kind: "failed"; error: ClientError };

const pollMs = 2000;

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
			if (result.ok) return { kind: "ready", machines: result.value.machines };
			return current.kind === "ready"
				? current
				: { kind: "failed", error: result.error };
		});
	}, []);

	useEffect(() => {
		void refresh();
		const timer = setInterval(() => void refresh(), pollMs);
		return () => clearInterval(timer);
	}, [refresh]);

	return { machines, refresh };
};
