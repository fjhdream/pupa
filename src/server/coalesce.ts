export interface Coalesced<T> {
	/** Starts the work, or joins the one run that begins after the current one. */
	run(): Promise<T>;
	/** Resolves once nothing runs or waits to run. It never rejects. */
	settled(): Promise<void>;
}

function ignore(): void {}

/**
 * Lets work run once at a time. Everyone who asks while it runs shares a single
 * run that starts afterwards, so each caller gets a run that began after the
 * call, and many callers cost at most one more run.
 */
export function coalesce<T>(work: () => Promise<T>): Coalesced<T> {
	let current: Promise<T> | undefined;
	let next: Promise<T> | undefined;

	function start(): Promise<T> {
		const started = work().finally(() => {
			current = undefined;
		});
		current = started;
		return started;
	}

	function run(): Promise<T> {
		if (next !== undefined) return next;
		if (current === undefined) return start();
		next = current.then(ignore, ignore).then(() => {
			next = undefined;
			return start();
		});
		return next;
	}

	async function settled(): Promise<void> {
		for (;;) {
			const last = next ?? current;
			if (last === undefined) return;
			await last.then(ignore, ignore);
		}
	}

	return { run, settled };
}
