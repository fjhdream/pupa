import type {
	AgentHost,
	RunnerKind,
	RunStep,
} from "../../../../packages/contract/src/events.ts";
import type {
	MachineConnectionId,
	MachineId,
	RunId,
} from "../../../../packages/contract/src/ids.ts";
import { machineAttachmentBlock } from "../../../../packages/contract/src/images.ts";
import type {
	MachineEvent,
	MachineJob,
	MachineProgramsReport,
	MachineResultRequest,
	MachineStepsRequest,
} from "../../../../packages/contract/src/machine-api.ts";
import {
	type Admission,
	admissionOf,
	type BlockedAdmission,
	checkingPrograms,
	offlinePrograms,
	programsFromReport,
} from "../../../../packages/contract/src/programs.ts";
import {
	unversioned,
	type Version,
} from "../../../../packages/contract/src/version.ts";
import { RunnerFailedError } from "../../../runtime/runner-failure.ts";
import { compatMachineJob } from "../images/index.ts";

export type MachineHost = Extract<AgentHost, { kind: "machine" }>;

export const disconnectGraceMs = 120_000;

export class MachineOfflineError extends Error {
	readonly machineName: string;
	constructor(machineName: string) {
		super(`The machine ${machineName} is not connected.`);
		this.name = "MachineOfflineError";
		this.machineName = machineName;
	}
}

export class MachineDisconnectedError extends Error {
	readonly machineName: string;
	constructor(machineName: string) {
		super(`The machine ${machineName} disconnected before the run finished.`);
		this.name = "MachineDisconnectedError";
		this.machineName = machineName;
	}
}

export class MachineRevokedError extends Error {
	readonly machineName: string;
	constructor(machineName: string) {
		super(`The machine ${machineName} was revoked before the run finished.`);
		this.name = "MachineRevokedError";
		this.machineName = machineName;
	}
}

export class MachineNotReadyError extends Error {
	readonly blocked: BlockedAdmission;
	constructor(blocked: BlockedAdmission) {
		super(blocked.hint);
		this.name = "MachineNotReadyError";
		this.blocked = blocked;
	}
}

type Settlement =
	| MachineResultRequest
	| { kind: "disconnected" }
	| { kind: "offline" }
	| { kind: "revoked" }
	| { kind: "not-ready"; error: MachineNotReadyError };

export type RunRecovery = {
	suspended(since: string, deadline: string): void;
	resuming(
		interruptedMs: number,
		reran: boolean,
	): Promise<{ prompt: string; systemPrompt: string } | undefined>;
};

// Where a machine run's work is stored. record stores one step batch unless
// the log already holds it. Both settle once the store has committed.
export type RunSink = {
	record(batch: number, steps: readonly RunStep[]): Promise<unknown>;
	ended: Promise<unknown>;
};

export type MachineConnection = {
	send(event: MachineEvent): void;
	close(): void;
	abort(): void;
};

const noConnection: MachineConnection = {
	send: () => {},
	close: () => {},
	abort: () => {},
};

// How a run stood when a restarted server adopted it.
export type Adopted =
	| { kind: "queued"; since: number } // never sent to a machine
	| { kind: "started"; since: number; deadline: number }; // the last process may have sent it

type InFlight = {
	machineId: MachineId;
	machineName: string;
	connection: MachineConnection;
	sink: RunSink;
	settle: (settlement: Settlement) => void;
	job: MachineJob;
	signal: AbortSignal;
	observer?: RunRecovery;
	noted: boolean;
	suspendedAt: number;
	// When this held run fails if its result has not landed. Zero while it is
	// on a live connection. A finished child keeps the deadline from the drop
	// that suspended it, so a later job can have its own.
	deadlineMs: number;
	// The child already exited. Keep the run until its result lands or the
	// original grace deadline fails it. Do not send the job again.
	resultOnly: boolean;
	resuming: boolean;
};

type Slot = {
	id: MachineConnectionId;
	connection: MachineConnection;
	programs: MachineProgramsReport["programs"] | null;
	done: Promise<void>;
	finish: () => void;
	contract: Version;
};

const blockedBy = (slot: Slot | undefined, job: MachineJob, name: string) =>
	machineAttachmentBlock(slot?.contract, job.agent.runner, job.images, name);

export type MachineHub = ReturnType<typeof createMachineHub>;

const whenDoneOrAbort = (done: Promise<void>, signal: AbortSignal) =>
	new Promise<void>((resolve) => {
		const finish = () => {
			signal.removeEventListener("abort", finish);
			resolve();
		};
		done.then(finish, finish);
		if (signal.aborted) finish();
		else signal.addEventListener("abort", finish, { once: true });
	});

const openSlot = (
	connection: MachineConnection,
): Omit<Slot, "id" | "contract"> => {
	let finish = () => {};
	const done = new Promise<void>((resolve) => {
		finish = resolve;
	});
	return { connection, programs: null, done, finish };
};

const iso = (ms: number) => new Date(ms).toISOString();

export const createMachineHub = ({
	graceMs = disconnectGraceMs,
	now = () => Date.now(),
}: {
	graceMs?: number;
	now?: () => number;
} = {}) => {
	const slots = new Map<MachineId, Slot>();
	const inFlight = new Map<RunId, InFlight>();
	const held = new Map<RunId, InFlight>();
	const graceUntil = new Map<MachineId, number>();
	const seenAt = new Map<MachineId, number>();
	const timers = new Map<MachineId, ReturnType<typeof setTimeout>>();
	const listeners = new Map<MachineId, Set<() => void>>();
	const intentional = new Set<MachineId>();
	const hurry = new Set<MachineId>();

	const wake = (machineId: MachineId) => {
		const waiting = listeners.get(machineId);
		if (waiting === undefined) return;
		for (const resolve of [...waiting]) resolve();
	};

	const listen = (machineId: MachineId, signal: AbortSignal) =>
		new Promise<void>((resolve) => {
			const waiting = listeners.get(machineId) ?? new Set();
			listeners.set(machineId, waiting);
			const done = () => {
				signal.removeEventListener("abort", done);
				waiting.delete(done);
				if (waiting.size === 0) listeners.delete(machineId);
				resolve();
			};
			waiting.add(done);
			if (signal.aborted) done();
			else signal.addEventListener("abort", done, { once: true });
		});

	const clearGrace = (machineId: MachineId) => {
		const timer = timers.get(machineId);
		if (timer !== undefined) clearTimeout(timer);
		timers.delete(machineId);
		graceUntil.delete(machineId);
	};

	const withinGrace = (machineId: MachineId) => {
		const deadline = graceUntil.get(machineId);
		return deadline !== undefined && now() < deadline;
	};

	const jobsOf = (machineId: MachineId) =>
		[...held.values()].filter((job) => job.machineId === machineId);

	const schedule = (machineId: MachineId) => {
		const existing = timers.get(machineId);
		if (existing !== undefined) clearTimeout(existing);
		const times = jobsOf(machineId)
			.map((job) => job.deadlineMs)
			.filter((time) => time > 0);
		const mention = graceUntil.get(machineId);
		if (mention !== undefined) times.push(mention);
		if (times.length === 0) {
			timers.delete(machineId);
			return;
		}
		const timer = setTimeout(
			() => expire(machineId),
			Math.max(0, Math.min(...times) - now()),
		);
		timer.unref();
		timers.set(machineId, timer);
	};

	const expire = (machineId: MachineId) => {
		for (const job of jobsOf(machineId)) {
			if (job.deadlineMs > now()) continue;
			held.delete(job.job.runId);
			job.settle({ kind: "disconnected" });
		}
		const mention = graceUntil.get(machineId);
		if (mention !== undefined && mention <= now()) graceUntil.delete(machineId);
		if (
			graceUntil.get(machineId) === undefined &&
			jobsOf(machineId).length === 0
		) {
			clearGrace(machineId);
		} else {
			schedule(machineId);
		}
		wake(machineId);
	};

	const arm = (machineId: MachineId) => {
		const existing = graceUntil.get(machineId);
		if (existing !== undefined) return existing;
		// The window opens at the last heartbeat. A drop does not start it over.
		const deadline = (seenAt.get(machineId) ?? now()) + graceMs;
		graceUntil.set(machineId, deadline);
		schedule(machineId);
		return deadline;
	};

	const announce = (job: InFlight, deadline: number) => {
		job.deadlineMs = deadline;
		if (job.noted) return;
		job.noted = true;
		job.suspendedAt = now();
		job.observer?.suspended(iso(job.suspendedAt), iso(deadline));
	};

	const suspendConnection = (connection: MachineConnection) => {
		const moved: InFlight[] = [];
		for (const [runId, job] of inFlight) {
			if (job.connection !== connection) continue;
			inFlight.delete(runId);
			held.set(runId, job);
			moved.push(job);
		}
		if (moved.length === 0) return;
		const machineId = moved[0]?.machineId ?? ("" as MachineId);
		const older = jobsOf(machineId).filter((job) => !moved.includes(job));
		// A finished child keeps its own deadline. A job that drops later gets
		// a full window from the latest heartbeat instead of that leftover.
		const fresh = older.length > 0 && older.every((job) => job.resultOnly);
		const deadline = fresh
			? (seenAt.get(machineId) ?? now()) + graceMs
			: arm(machineId);
		if (fresh) {
			const previous = graceUntil.get(machineId);
			graceUntil.set(
				machineId,
				previous === undefined ? deadline : Math.max(previous, deadline),
			);
		}
		for (const job of moved) announce(job, deadline);
		if (fresh) schedule(machineId);
	};

	const releaseRevoked = (
		machineId: MachineId,
		connection: MachineConnection,
	) => {
		clearGrace(machineId);
		for (const [runId, job] of inFlight) {
			if (job.connection === connection) {
				inFlight.delete(runId);
				job.settle({ kind: "revoked" });
			}
		}
		for (const job of jobsOf(machineId)) {
			held.delete(job.job.runId);
			job.settle({ kind: "revoked" });
		}
		wake(machineId);
	};

	const redispatch = async (machineId: MachineId) => {
		const slot = slots.get(machineId);
		if (slot?.programs == null || intentional.has(machineId)) return;
		const programs = programsFromReport(slot.programs, slot.contract);
		for (const job of jobsOf(machineId)) {
			if (slots.get(machineId) !== slot || intentional.has(machineId)) return;
			if (job.resultOnly || job.resuming) continue;
			const admission = admissionOf(
				job.machineName,
				job.job.agent.runner,
				"online",
				programs[job.job.agent.runner],
			);
			if (admission.kind !== "ready") {
				job.settle({
					kind: "not-ready",
					error: new MachineNotReadyError(admission),
				});
				continue;
			}
			const detail = blockedBy(slot, job.job, job.machineName);
			if (detail !== undefined) {
				job.settle({ kind: "failed", failure: { reason: "agent", detail } });
				continue;
			}
			const interruptedMs = Math.max(0, now() - job.suspendedAt);
			job.resuming = true;
			let fresh: { prompt: string; systemPrompt: string } | undefined;
			try {
				fresh = await job.observer?.resuming(interruptedMs, true);
			} catch (error) {
				job.resuming = false;
				if (held.get(job.job.runId) === job && !job.signal.aborted) {
					job.settle({
						kind: "failed",
						failure: {
							reason: "agent",
							detail:
								error instanceof Error
									? error.message
									: "The run could not be resumed.",
						},
					});
				}
				continue;
			}
			job.resuming = false;
			if (
				held.get(job.job.runId) !== job ||
				job.resultOnly ||
				job.signal.aborted
			) {
				continue;
			}
			if (slots.get(machineId) !== slot || intentional.has(machineId)) {
				if (
					slots.get(machineId)?.programs != null &&
					!intentional.has(machineId)
				) {
					void redispatch(machineId);
				}
				return;
			}
			if (fresh !== undefined) {
				job.job = {
					...job.job,
					prompt: fresh.prompt,
					systemPrompt: fresh.systemPrompt,
				};
			}
			held.delete(job.job.runId);
			job.connection = slot.connection;
			job.noted = false;
			inFlight.set(job.job.runId, job);
			slot.connection.send({
				kind: "job",
				job: compatMachineJob(slot.contract, job.job),
			});
		}
		if (
			slots.get(machineId) === slot &&
			!intentional.has(machineId) &&
			jobsOf(machineId).length === 0
		) {
			clearGrace(machineId);
		}
	};

	const disconnect = (machineId: MachineId, connection: MachineConnection) => {
		const slot = slots.get(machineId);
		if (slot?.connection !== connection) return;
		slots.delete(machineId);
		slot.finish();
		if (intentional.delete(machineId)) {
			clearGrace(machineId);
			for (const [runId, job] of inFlight) {
				if (job.connection === connection) {
					inFlight.delete(runId);
					job.settle({ kind: "disconnected" });
				}
			}
			for (const job of jobsOf(machineId)) {
				held.delete(job.job.runId);
				job.settle({ kind: "disconnected" });
			}
			wake(machineId);
			return;
		}
		suspendConnection(connection);
		arm(machineId);
		wake(machineId);
	};

	const jobOf = (machineId: MachineId, runId: RunId) => {
		const job = inFlight.get(runId) ?? held.get(runId);
		return job?.machineId === machineId ? job : undefined;
	};

	const statusOf = (machineId: MachineId) => {
		const slot = slots.get(machineId);
		if (slot === undefined || intentional.has(machineId)) {
			return { online: false, programs: offlinePrograms() };
		}
		if (slot.programs === null) {
			return { online: true, programs: checkingPrograms() };
		}
		return {
			online: true,
			programs: programsFromReport(slot.programs, slot.contract),
		};
	};

	const readyConnection = (
		machineId: MachineId,
		machineName: string,
		runner: RunnerKind,
	):
		| { kind: "wait"; done: Promise<void> }
		| { kind: "retry" }
		| { kind: "offline" }
		| { kind: "not-ready"; error: MachineNotReadyError }
		| { kind: "send"; connection: MachineConnection } => {
		const slot = slots.get(machineId);
		if (slot === undefined || intentional.has(machineId)) {
			return { kind: "offline" };
		}
		const programs = slot.programs;
		if (programs === null) return { kind: "wait", done: slot.done };
		const admission = admissionOf(
			machineName,
			runner,
			"online",
			programsFromReport(programs, slot.contract)[runner],
		);
		if (admission.kind !== "ready") {
			return {
				kind: "not-ready",
				error: new MachineNotReadyError(admission),
			};
		}
		if (slots.get(machineId) !== slot || slot.programs !== programs) {
			return { kind: "retry" };
		}
		return { kind: "send", connection: slot.connection };
	};

	return {
		connect: (
			machineId: MachineId,
			connectionId: MachineConnectionId,
			connection: MachineConnection,
			contract: Version = unversioned,
		) => {
			intentional.delete(machineId);
			seenAt.set(machineId, now());
			const previous = slots.get(machineId);
			const slot = { id: connectionId, ...openSlot(connection), contract };
			slots.set(machineId, slot);
			if (previous !== undefined) {
				suspendConnection(previous.connection);
				previous.finish();
				previous.connection.send({ kind: "replaced" });
				previous.connection.close();
			}
			wake(machineId);
			return () => disconnect(machineId, connection);
		},
		beat: (machineId: MachineId) => {
			seenAt.set(machineId, now());
		},
		isOnline: (machineId: MachineId) =>
			slots.has(machineId) && !intentional.has(machineId),
		contractOf: (machineId: MachineId) => slots.get(machineId)?.contract,
		requestReconnect: (machineId: MachineId) => {
			hurry.add(machineId);
		},
		takeReconnect: (machineId: MachineId) => hurry.delete(machineId),
		mentionable: (machineId: MachineId) =>
			!slots.has(machineId) && withinGrace(machineId),
		status: statusOf,
		admission: (
			machineId: MachineId,
			machineName: string,
			runner: RunnerKind,
		): Admission => {
			const { online, programs } = statusOf(machineId);
			return admissionOf(
				machineName,
				runner,
				online ? "online" : "offline",
				programs[runner],
				!online && withinGrace(machineId),
			);
		},
		claim: (
			machineId: MachineId,
			connectionId: MachineConnectionId,
			runs: readonly { runId: RunId; phase: "alive" | "exited" }[],
		): RunId[] | undefined => {
			const slot = slots.get(machineId);
			if (slot === undefined || slot.id !== connectionId) return undefined;
			const phaseOf = new Map(runs.map((run) => [run.runId, run.phase]));
			const accepted: RunId[] = [];
			for (const job of jobsOf(machineId)) {
				const phase = phaseOf.get(job.job.runId);
				if (phase === undefined) continue;
				job.connection = slot.connection;
				accepted.push(job.job.runId);
				// The process already finished. Leave the run held so the
				// original deadline still fails it if the result never lands,
				// and do not resume or send it again.
				const interruptedMs = Math.max(0, now() - job.suspendedAt);
				if (phase === "exited") {
					job.resultOnly = true;
					continue;
				}
				held.delete(job.job.runId);
				job.resultOnly = false;
				job.noted = false;
				inFlight.set(job.job.runId, job);
				void job.observer
					?.resuming(interruptedMs, false)
					.catch((error: unknown) => {
						job.connection.send({ kind: "cancel", runId: job.job.runId });
						job.settle({
							kind: "failed",
							failure: {
								reason: "agent",
								detail:
									error instanceof Error
										? error.message
										: "The run could not be resumed.",
							},
						});
					});
			}
			return accepted;
		},
		reportPrograms: (
			machineId: MachineId,
			connectionId: MachineConnectionId,
			programs: MachineProgramsReport["programs"],
		): boolean => {
			const slot = slots.get(machineId);
			if (slot === undefined || slot.id !== connectionId) return false;
			slot.programs = programs;
			slot.finish();
			void redispatch(machineId);
			return true;
		},
		// Revocation. The token will not connect again, so the runs fail now.
		drop: (machineId: MachineId) => {
			const slot = slots.get(machineId);
			intentional.delete(machineId);
			if (slot === undefined) {
				releaseRevoked(machineId, noConnection);
				return;
			}
			slots.delete(machineId);
			slot.finish();
			releaseRevoked(machineId, slot.connection);
			slot.connection.abort();
		},
		// A person stopped this machine on purpose. The next stream end cancels
		// runs instead of starting a grace period.
		markStopped: (machineId: MachineId) => {
			const slot = slots.get(machineId);
			clearGrace(machineId);
			for (const job of jobsOf(machineId)) {
				held.delete(job.job.runId);
				job.settle({ kind: "disconnected" });
			}
			if (slot !== undefined) {
				intentional.add(machineId);
				slot.finish();
			}
			wake(machineId);
		},
		beginShutdown: () => {
			for (const machineId of slots.keys()) intentional.add(machineId);
			for (const timer of timers.values()) clearTimeout(timer);
			timers.clear();
			graceUntil.clear();
		},
		noteGrace: (machineId: MachineId, deadlineMs: number) => {
			if (slots.has(machineId) || now() >= deadlineMs) return;
			clearGrace(machineId);
			graceUntil.set(machineId, deadlineMs);
			const timer = setTimeout(
				() => expire(machineId),
				Math.max(0, deadlineMs - now()),
			);
			timer.unref();
			timers.set(machineId, timer);
		},
		dispatch: (
			{ machineId, machineName }: MachineHost,
			job: MachineJob,
			sink: RunSink,
			signal: AbortSignal,
			observer?: RunRecovery,
			adopted?: Adopted,
		): Promise<{ reply: string }> =>
			new Promise((resolve, reject) => {
				const track = (
					connection: MachineConnection,
					outgoing: MachineJob,
				): InFlight => {
					const tracked: InFlight = {
						machineId,
						machineName,
						connection,
						sink,
						settle: () => {},
						job: outgoing,
						signal,
						observer,
						noted: false,
						suspendedAt: now(),
						deadlineMs: 0,
						resultOnly: false,
						resuming: false,
					};
					const abort = () => {
						const live = inFlight.get(job.runId);
						inFlight.delete(job.runId);
						held.delete(job.runId);
						if (live !== undefined) {
							live.connection.send({
								kind: "cancel",
								runId: job.runId,
							});
						}
						reject(signal.reason);
					};
					signal.addEventListener("abort", abort, { once: true });
					tracked.settle = (settlement) => {
						inFlight.delete(job.runId);
						held.delete(job.runId);
						if (slots.has(machineId) && jobsOf(machineId).length === 0) {
							clearGrace(machineId);
						}
						signal.removeEventListener("abort", abort);
						switch (settlement.kind) {
							case "replied":
								resolve({ reply: settlement.reply });
								return;
							case "failed":
								reject(new RunnerFailedError(settlement.failure));
								return;
							case "disconnected":
								reject(new MachineDisconnectedError(machineName));
								return;
							case "offline":
								reject(new MachineOfflineError(machineName));
								return;
							case "revoked":
								reject(new MachineRevokedError(machineName));
								return;
							case "not-ready":
								reject(settlement.error);
								return;
							default: {
								const _exhaustive: never = settlement;
								return _exhaustive;
							}
						}
					};
					return tracked;
				};
				if (adopted?.kind === "started") {
					// The machine may still run this job or hold its result. Hold
					// it as a dropped socket does, with no await first: the server
					// adopts runs before it listens, so the run is held before the
					// machine can claim it or post its steps and result.
					if (signal.aborted) {
						reject(signal.reason);
						return;
					}
					const tracked = track(noConnection, job);
					tracked.noted = true;
					tracked.suspendedAt = adopted.since;
					tracked.deadlineMs = adopted.deadline;
					held.set(job.runId, tracked);
					schedule(machineId);
					// The machine claims before it reports programs, so a held
					// run it has not claimed by then is not on it.
					if (slots.get(machineId)?.programs != null) {
						void redispatch(machineId);
					}
					return;
				}
				void (async () => {
					// An adopted run must resume even when the machine is online,
					// so the card does not stay on 等待连接.
					let announced = adopted !== undefined;
					let suspendedAt = adopted?.since ?? now();
					let outgoing = job;
					try {
						for (;;) {
							if (signal.aborted) throw signal.reason;
							const ready = readyConnection(
								machineId,
								machineName,
								job.agent.runner,
							);
							if (ready.kind === "retry") continue;
							if (ready.kind === "wait") {
								await whenDoneOrAbort(ready.done, signal);
								continue;
							}
							if (ready.kind === "offline") {
								if (!withinGrace(machineId)) {
									throw new MachineOfflineError(machineName);
								}
								const deadline = graceUntil.get(machineId) ?? now();
								if (!announced) {
									announced = true;
									suspendedAt = now();
									observer?.suspended(iso(suspendedAt), iso(deadline));
								}
								await listen(machineId, signal);
								continue;
							}
							if (ready.kind === "not-ready") throw ready.error;
							const detail = blockedBy(
								slots.get(machineId),
								outgoing,
								machineName,
							);
							if (detail !== undefined) {
								throw new RunnerFailedError({ reason: "agent", detail });
							}
							if (announced) {
								const fresh = await observer?.resuming(
									Math.max(0, now() - suspendedAt),
									false,
								);
								if (fresh !== undefined) {
									outgoing = {
										...outgoing,
										prompt: fresh.prompt,
										systemPrompt: fresh.systemPrompt,
									};
								}
								announced = false;
								// The socket may have died while we were writing the
								// resume. Ask readyConnection again before sending.
								continue;
							}
							inFlight.set(outgoing.runId, track(ready.connection, outgoing));
							ready.connection.send({
								kind: "job",
								job: compatMachineJob(slots.get(machineId)?.contract, outgoing),
							});
							return;
						}
					} catch (error) {
						reject(error);
					}
				})();
			}),
		steps: async (
			machineId: MachineId,
			runId: RunId,
			{ batch, steps }: MachineStepsRequest,
		): Promise<boolean> => {
			const job = jobOf(machineId, runId);
			if (job === undefined) return false;
			await job.sink.record(batch, steps);
			return true;
		},
		finish: async (
			machineId: MachineId,
			runId: RunId,
			result: MachineResultRequest,
		): Promise<boolean> => {
			const job = jobOf(machineId, runId);
			if (job === undefined) return false;
			job.settle(result);
			await job.sink.ended;
			return true;
		},
	};
};
