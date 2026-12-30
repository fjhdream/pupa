import { setTimeout as delay } from "node:timers/promises";

// How long a process group that was told to stop has before SIGKILL.
const stopGraceMs = 2_000;
// How long SIGKILL is given to work.
const killWaitMs = 2_000;

// False when the group has no process left.
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
	try {
		return process.kill(-pid, signal);
	} catch {
		// There is nothing to signal.
		return false;
	}
}

// Waits for a group that was told to stop, and kills what is left of it after
// the grace period. False when something outlived that too.
export async function groupGone(pid: number): Promise<boolean> {
	const start = performance.now();
	for (;;) {
		const waited = performance.now() - start;
		if (!signalGroup(pid, waited < stopGraceMs ? 0 : "SIGKILL")) return true;
		if (waited > stopGraceMs + killWaitMs) return false;
		await delay(50);
	}
}

// Stops every process in the group that `pid` leads, and resolves when they
// have ended. False when something could not be stopped.
export async function stopGroup(pid: number): Promise<boolean> {
	return !signalGroup(pid, "SIGTERM") || (await groupGone(pid));
}
