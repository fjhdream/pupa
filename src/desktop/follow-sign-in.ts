import type { Logger } from "../runtime/log.ts";
import { loggedError, type RemoteMachineEnd } from "./remote-machine.ts";

const sessionCookie = "pupa_session";
const firstBackoffMs = 1000;
const maxBackoffMs = 60_000;

// Everything known about the session, so that another cookie starts afresh.
type SignIn =
	| { state: "none"; cookie?: undefined }
	// leave() is still due.
	| { state: "signed-out"; cookie?: undefined }
	// `delayMs` is how long the next try waits if this one fails.
	| { state: "waiting"; cookie: string; confirmed: boolean; delayMs: number }
	| {
			state: "running";
			cookie: string;
			abort: AbortController;
			delayMs: number;
	  }
	// Another program uses the token of this machine.
	| { state: "replaced"; cookie: string }
	// The machine was removed, and only the person may ask for a new one.
	| { state: "revoked"; cookie: string }
	| { state: "backoff"; cookie: string; until: number; delayMs: number };

export function followRemoteSignIn({
	readCookie,
	watch,
	start,
	leave,
	log,
	onChange,
	now = Date.now,
}: {
	readCookie(): Promise<string | undefined>;
	watch(refresh: () => void): () => void;
	start(
		cookie: string,
		signal: AbortSignal,
		confirmRevoked?: boolean,
	): Promise<RemoteMachineEnd>;
	/** Takes this computer off the service after a sign-out. */
	leave(): Promise<void>;
	log: Logger;
	onChange?: () => void;
	now?: () => number;
}): {
	reconnectNeeded(): boolean;
	reconnect(): boolean;
	/** Stops following. A program in the background keeps running. */
	stop(): Promise<void>;
	/** Stops following and takes this computer off the service. */
	stopAndLeave(): Promise<void>;
} {
	let stopped = false;
	let signIn: SignIn = { state: "none" };
	let tail = Promise.resolve();

	function enqueue(work: () => Promise<void>) {
		tail = tail.then(work, work);
		return tail;
	}

	function enter(next: SignIn) {
		const wasRevoked = signIn.state === "revoked";
		signIn = next;
		if (wasRevoked !== (next.state === "revoked")) onChange?.();
	}

	// Runs one at a time, so a start has ended before the next one begins.
	async function proceed() {
		const due = signIn;
		// A sign-out still counts when the app quits right after it.
		if (due.state === "signed-out") {
			enter({ state: "none" });
			await leave();
			return;
		}
		if (due.state !== "waiting" || stopped) return;
		const { cookie, confirmed } = due;
		const abort = new AbortController();
		enter({ state: "running", cookie, abort, delayMs: due.delayMs });
		const startedAt = now();
		let end: RemoteMachineEnd = "stopped";
		try {
			end = await start(cookie, abort.signal, confirmed);
		} catch (error) {
			if (!abort.signal.aborted) {
				log.error("desktop.machine_stopped", { error: loggedError(error) });
			}
		}
		if (abort.signal.aborted) return;
		switch (end) {
			case "replaced":
				enter({ state: "replaced", cookie });
				return;
			case "token-rejected":
			case "revoked":
				enter({ state: "revoked", cookie });
				return;
			case "stopped":
			case "signed-out": {
				const endedAt = now();
				const delayMs =
					endedAt - startedAt > maxBackoffMs ? firstBackoffMs : due.delayMs;
				enter({
					state: "backoff",
					cookie,
					until: endedAt + delayMs,
					delayMs: Math.min(delayMs * 2, maxBackoffMs),
				});
				return;
			}
			default: {
				const unreachable: never = end;
				return unreachable;
			}
		}
	}

	function apply(cookie: string | undefined) {
		if (cookie !== signIn.cookie) {
			if (signIn.state === "running") signIn.abort.abort();
			enter(
				cookie === undefined
					? { state: "signed-out" }
					: {
							state: "waiting",
							cookie,
							confirmed: false,
							delayMs: firstBackoffMs,
						},
			);
		} else if (signIn.state === "backoff" && now() >= signIn.until) {
			enter({
				state: "waiting",
				cookie: signIn.cookie,
				confirmed: false,
				delayMs: signIn.delayMs,
			});
		} else {
			return;
		}
		void enqueue(proceed);
	}

	function refresh() {
		void readCookie().then(
			(cookie) => {
				if (!stopped) apply(cookie);
			},
			(error) => {
				if (stopped) return;
				log.error("desktop.session_cookie_unreadable", {
					error: loggedError(error),
				});
			},
		);
	}

	const unwatch = watch(refresh);
	refresh();

	function stop() {
		stopped = true;
		unwatch();
		if (signIn.state === "running") signIn.abort.abort();
		return tail;
	}

	return {
		reconnectNeeded: () => signIn.state === "revoked" && !stopped,
		reconnect: () => {
			if (signIn.state !== "revoked" || stopped) return false;
			enter({
				state: "waiting",
				cookie: signIn.cookie,
				confirmed: true,
				delayMs: firstBackoffMs,
			});
			void enqueue(proceed);
			return true;
		},
		stop,
		stopAndLeave: () => {
			void stop();
			return enqueue(leave);
		},
	};
}

export function serverSession({ cookies }: Electron.Session, origin: string) {
	return {
		async readCookie() {
			const [found] = await cookies.get({
				url: `${origin}/`,
				name: sessionCookie,
			});
			return found === undefined || found.value === ""
				? undefined
				: `${sessionCookie}=${found.value}`;
		},
		watch(refresh: () => void) {
			function onChange(_event: Electron.Event, cookie: Electron.Cookie) {
				if (cookie.name === sessionCookie) refresh();
			}
			cookies.on("changed", onChange);
			const timer = setInterval(refresh, 1000);
			return () => {
				cookies.removeListener("changed", onChange);
				clearInterval(timer);
			};
		},
	};
}
