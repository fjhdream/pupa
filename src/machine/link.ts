import {
	type MachineOptions,
	MachineReplacedError,
	MachineTokenRejectedError,
	runMachine,
} from "./run-machine.ts";

// Connects this computer as a machine from inside the desktop app. It turns
// the machine program's ways of stopping into the outcomes the server's
// local-computer link expects, so the server never imports this program.
export const linkLocalMachine =
	({
		runners,
		probe,
		mounts,
	}: Pick<MachineOptions, "runners" | "probe" | "mounts">) =>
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
			});
			return "stopped";
		} catch (error) {
			if (error instanceof MachineTokenRejectedError) return "token-rejected";
			if (error instanceof MachineReplacedError) return "replaced";
			throw error;
		}
	};
