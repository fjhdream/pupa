import { setTimeout as sleep } from "node:timers/promises";

// Says whether the work settled within the time. Work that did not goes on.
export async function settledWithin(
	work: Promise<unknown>,
	ms: number,
): Promise<boolean> {
	const timer = new AbortController();
	try {
		return await Promise.race([
			work.then(
				() => true,
				() => true,
			),
			sleep(ms, false, { signal: timer.signal }),
		]);
	} finally {
		timer.abort();
	}
}
