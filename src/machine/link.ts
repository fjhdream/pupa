import type { MachineToken } from "../../packages/contract/src/machine-api.ts";
import type { Logger } from "../runtime/log.ts";
import {
	type MachineOptions,
	MachineReplacedError,
	MachineTokenRejectedError,
	runMachine,
} from "./run-machine.ts";

export type LocalMachineLink = (link: {
	serverUrl: string;
	token: MachineToken;
	workspacesRoot: string;
	log: Logger;
	signal: AbortSignal;
}) => Promise<"stopped" | "token-rejected" | "replaced">;

// Connects this computer as a machine from inside the desktop app.
export const linkLocalMachine =
	({
		runners,
		probe,
		mounts,
		allowTailnetHttp,
		transport,
	}: Pick<
		MachineOptions,
		"runners" | "probe" | "mounts" | "allowTailnetHttp" | "transport"
	>): LocalMachineLink =>
	async (
		link: Pick<
			MachineOptions,
			"serverUrl" | "token" | "workspacesRoot" | "log" | "signal"
		>,
	): Promise<"stopped" | "token-rejected" | "replaced"> => {
		try {
			await runMachine({
				...link,
				runners,
				...(probe === undefined ? {} : { probe }),
				...(mounts === undefined ? {} : { mounts }),
				...(allowTailnetHttp === undefined ? {} : { allowTailnetHttp }),
				...(transport === undefined ? {} : { transport }),
			});
			return "stopped";
		} catch (error) {
			if (error instanceof MachineTokenRejectedError) return "token-rejected";
			if (error instanceof MachineReplacedError) return "replaced";
			throw error;
		}
	};
