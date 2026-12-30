import type { Run } from "@pupa/contract/room.ts";
import { type FeedEntry, retryAttempt } from "../runs/index.ts";

/** The failure that brings the machine back into play, if the run ended with one. */
export function recoverable(run: Run) {
	if (run.status.kind !== "finished" || run.status.outcome.kind !== "failed") {
		return null;
	}
	const { failure } = run.status.outcome;
	if (
		failure.reason === "machine-disconnected" ||
		failure.reason === "machine-offline" ||
		failure.reason === "machine-revoked"
	) {
		return failure;
	}
	return null;
}

/** Whether a row still offers to reconnect a machine, which only its owner may do. */
export function offersReconnect(entries: readonly FeedEntry[]) {
	return entries.some((entry) => {
		if (entry.kind === "recovery") {
			return (
				entry.cause !== "revoked" &&
				entry.requests.some(({ followUp }) => followUp === undefined)
			);
		}
		if (entry.kind !== "group") return false;
		const runs = entry.runs.map(({ run }) => run);
		return runs.some((run) => {
			const failure = recoverable(run);
			return (
				failure !== null &&
				failure.reason !== "machine-revoked" &&
				retryAttempt(runs, run) !== null
			);
		});
	});
}
