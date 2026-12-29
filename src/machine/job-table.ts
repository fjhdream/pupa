import type {
	RunId,
	WorkspaceSyncId,
} from "../../packages/contract/src/ids.ts";
import type { MachineRunReport } from "../../packages/contract/src/machine-api.ts";
import type { Logger } from "../runtime/log.ts";
import type { MachineDiagnostics } from "./diagnostics.ts";

// alive: the work goes on. stopping: it was told to stop, and nobody waits for
// its result. exited: the work is over, and its result is on the way.
type JobPhase = "alive" | "stopping" | "exited";

interface Job {
	readonly epoch: number;
	readonly controller: AbortController;
	phase: JobPhase;
}

/** What the work of one job sees of the table. */
export interface TrackedJob {
	readonly runId: RunId;
	readonly epoch: number;
	/** Aborts when the job has to stop, or the whole program. */
	readonly signal: AbortSignal;
	/**
	 * Says that the job has its result. False when it was stopped before that.
	 * Afterwards only the end of the program aborts the signal, so neither the
	 * server nor the local grace can take the result back.
	 */
	finish(): boolean;
}

export interface JobTable {
	/** Does nothing for a run that is already here, or when every slot is taken. */
	start(
		run: { runId: RunId; epoch?: number },
		work: (job: TrackedJob) => Promise<void>,
	): void;
	/** Does nothing for a sync that is already going. */
	startSync(syncId: WorkspaceSyncId, work: () => Promise<void>): void;
	abort(runId: RunId): void;
	/** The runs this program still answers for. */
	report(): MachineRunReport[];
	freeSlots(): number;
	/** Has `listener` called whenever a job leaves its slot. Only one listens at a time. */
	onSlotFreed(listener: (() => void) | undefined): void;
	/** Starts the local grace. When it ends, every job still at work stops. */
	disconnected(): void;
	connected(): void;
	/** Whether there has been nothing to do for this long. */
	idleFor(ms: number): boolean;
	/** Waits for all work to end. */
	drain(): Promise<void>;
}

export function createJobTable({
	maxJobs,
	graceMs,
	signal,
	log,
	diagnostics,
	dropConnection,
}: {
	maxJobs: number;
	graceMs: number;
	/** Aborts when the program stops. */
	signal: AbortSignal;
	log: Logger;
	diagnostics: MachineDiagnostics;
	dropConnection: () => void;
}): JobTable {
	const jobs = new Map<RunId, Job>();
	const syncs = new Set<WorkspaceSyncId>();
	const working = new Set<Promise<void>>();
	let idleSince = Date.now();
	let localGrace: NodeJS.Timeout | undefined;
	let slotFreed: (() => void) | undefined;

	function track(work: Promise<void>, ended: () => void) {
		const done = work
			.catch((error: unknown) => {
				log.error("machine.work_failed", { error });
			})
			.finally(() => {
				ended();
				working.delete(done);
				if (working.size === 0) idleSince = Date.now();
			});
		working.add(done);
	}

	function stop(job: Job) {
		if (job.phase !== "alive") return;
		job.phase = "stopping";
		job.controller.abort();
	}

	function endLocalGrace() {
		clearTimeout(localGrace);
		localGrace = undefined;
	}

	return {
		start: ({ runId, epoch = 0 }, work) => {
			if (jobs.has(runId) || jobs.size >= maxJobs) return;
			const job: Job = {
				epoch,
				controller: new AbortController(),
				phase: "alive",
			};
			const jobSignal = AbortSignal.any([job.controller.signal, signal]);
			function finish() {
				if (jobSignal.aborted) return false;
				job.phase = "exited";
				return true;
			}
			jobs.set(runId, job);
			diagnostics.setHeldRunCount(jobs.size);
			track(work({ runId, epoch, signal: jobSignal, finish }), () => {
				jobs.delete(runId);
				diagnostics.setHeldRunCount(jobs.size);
				slotFreed?.();
			});
		},
		startSync: (syncId, work) => {
			if (syncs.has(syncId)) return;
			syncs.add(syncId);
			track(work(), () => syncs.delete(syncId));
		},
		abort: (runId) => {
			const job = jobs.get(runId);
			if (job !== undefined) stop(job);
		},
		report: () =>
			[...jobs].flatMap(([runId, { epoch, phase }]) =>
				phase === "stopping" ? [] : [{ runId, epoch, phase }],
			),
		freeSlots: () => maxJobs - jobs.size,
		onSlotFreed: (listener) => {
			slotFreed = listener;
		},
		disconnected: () => {
			if (localGrace !== undefined || jobs.size === 0) return;
			localGrace = setTimeout(() => {
				localGrace = undefined;
				for (const job of jobs.values()) {
					stop(job);
				}
				dropConnection();
				diagnostics.hub.recordEvent({
					level: "warn",
					domain: "machine_runs",
					event: "machine.grace_elapsed",
					fields: { heldRunCount: jobs.size },
				});
				log.info("machine.grace_elapsed");
			}, graceMs);
			localGrace.unref();
		},
		connected: endLocalGrace,
		idleFor: (ms) => working.size === 0 && Date.now() - idleSince >= ms,
		drain: async () => {
			endLocalGrace();
			await Promise.all(working);
		},
	};
}

/** Lets one piece of work at a time into each workspace, in the order they ask. */
export function createWorkspaceLock() {
	const tails = new Map<string, Promise<void>>();
	return async function withWorkspaceLock<T>(
		key: string,
		work: () => Promise<T>,
	): Promise<T> {
		const turn = (tails.get(key) ?? Promise.resolve()).then(work);
		const tail = turn.then(
			() => {},
			() => {},
		);
		tails.set(key, tail);
		try {
			return await turn;
		} finally {
			if (tails.get(key) === tail) tails.delete(key);
		}
	};
}

export type WithWorkspaceLock = ReturnType<typeof createWorkspaceLock>;
