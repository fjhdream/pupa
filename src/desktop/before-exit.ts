import type { Logger } from "../runtime/log.ts";
import type { DesktopUpdater } from "./updater.ts";

/**
 * Does what is left to do before the app exits, and resolves with the exit
 * code. It never rejects, because an app that stays open here cannot be quit.
 */
export async function finishBeforeExit({
	stopMachine,
	updater,
	log,
}: {
	stopMachine(): Promise<void>;
	updater?: Pick<DesktopUpdater, "stop" | "applyStagedOnExit">;
	log: Logger;
}): Promise<number> {
	let exitCode = 0;
	try {
		updater?.stop();
		await stopMachine();
	} catch (error) {
		log.error("desktop.stop_failed", { error });
		exitCode = 1;
	}
	try {
		updater?.applyStagedOnExit();
	} catch (error) {
		log.error("desktop.update_failed", { error });
		exitCode = 1;
	}
	return exitCode;
}
