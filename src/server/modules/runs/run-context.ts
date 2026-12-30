import type { MachineId } from "../../../../packages/contract/src/ids.ts";
import type { Logger } from "../../../runtime/log.ts";
import type { EventStream } from "../../event-stream.ts";
import type { Rooms } from "../rooms/index.ts";
import type { RunsStore } from "./store.ts";

/** What every part of the run coordinator works with. */
export interface RunContext {
	readonly store: RunsStore;
	readonly rooms: Rooms;
	readonly eventStream: EventStream;
	readonly log: Logger;
	/** Aborts once the coordinator starts to shut down. */
	readonly stopping: AbortSignal;
	/** How long a machine that went away may take to come back. */
	readonly graceMs: number;
	/** How long a server may take to wake a cloud sandbox. 0 when it cannot. */
	readonly sandboxWakeMs: number;
	readonly machineLeaseTtlMs: number;
	now(): number;
}

/** Tells the open pulls of a machine that there may be something for them. */
export function wakeMachine(
	eventStream: EventStream,
	machineId: MachineId,
): Promise<void> {
	return eventStream.publishControl({
		kind: "run.wakeup",
		hostKind: "machine",
		machineId,
	});
}

export function isoAt(ms: number): string {
	return new Date(ms).toISOString();
}
