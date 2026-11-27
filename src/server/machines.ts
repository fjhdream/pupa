import type {
	AgentHost,
	RunnerKind,
	RunStep,
} from "../../packages/contract/src/events.ts";
import type {
	MachineConnectionId,
	MachineId,
	RunId,
} from "../../packages/contract/src/ids.ts";
import type {
	MachineEvent,
	MachineJob,
	MachineProgramsReport,
	MachineResultRequest,
	MachineStepsRequest,
} from "../../packages/contract/src/machine-api.ts";
import {
	type Admission,
	admissionOf,
	checkingPrograms,
	offlinePrograms,
	programsFromReport,
} from "../../packages/contract/src/programs.ts";
import { RunnerFailedError } from "../runtime/runner-failure.ts";

export type MachineHost = Extract<AgentHost, { kind: "machine" }>;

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

export class MachineNotReadyError extends Error {
	readonly machineName: string;
	readonly runner: RunnerKind;
	readonly hint: string;
	constructor(machineName: string, runner: RunnerKind, hint: string) {
		super(hint);
		this.name = "MachineNotReadyError";
		this.machineName = machineName;
		this.runner = runner;
		this.hint = hint;
	}
}

type Settlement = MachineResultRequest | { kind: "disconnected" };

export type MachineConnection = {
	send(event: MachineEvent): void;
	close(): void;
	abort(): void;
};

type InFlight = {
	machineId: MachineId;
	connection: MachineConnection;
	nextBatch: number;
	emit: (step: RunStep) => void;
	settle: (settlement: Settlement) => void;
};

type Slot = {
	id: MachineConnectionId;
	connection: MachineConnection;
	programs: MachineProgramsReport["programs"] | null;
	done: Promise<void>;
	finish: () => void;
};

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

const openSlot = (connection: MachineConnection): Omit<Slot, "id"> => {
	let finish = () => {};
	const done = new Promise<void>((resolve) => {
		finish = resolve;
	});
	return { connection, programs: null, done, finish };
};

export const createMachineHub = () => {
	const slots = new Map<MachineId, Slot>();
	const inFlight = new Map<RunId, InFlight>();

	const release = (connection: MachineConnection) => {
		for (const job of inFlight.values()) {
			if (job.connection === connection) {
				job.settle({ kind: "disconnected" });
			}
		}
	};

	const disconnect = (machineId: MachineId, connection: MachineConnection) => {
		const slot = slots.get(machineId);
		if (slot?.connection !== connection) return;
		slots.delete(machineId);
		slot.finish();
		release(connection);
	};

	const jobOf = (machineId: MachineId, runId: RunId) => {
		const job = inFlight.get(runId);
		return job?.machineId === machineId ? job : undefined;
	};

	const statusOf = (machineId: MachineId) => {
		const slot = slots.get(machineId);
		if (slot === undefined) {
			return { online: false, programs: offlinePrograms() };
		}
		if (slot.programs === null) {
			return { online: true, programs: checkingPrograms() };
		}
		return { online: true, programs: programsFromReport(slot.programs) };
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
		if (slot === undefined) return { kind: "offline" };
		const programs = slot.programs;
		if (programs === null) return { kind: "wait", done: slot.done };
		const admission = admissionOf(
			machineName,
			runner,
			"online",
			programsFromReport(programs)[runner],
		);
		if (admission.kind !== "ready") {
			return {
				kind: "not-ready",
				error: new MachineNotReadyError(machineName, runner, admission.hint),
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
		) => {
			const previous = slots.get(machineId);
			const slot = { id: connectionId, ...openSlot(connection) };
			slots.set(machineId, slot);
			if (previous !== undefined) {
				release(previous.connection);
				previous.finish();
				previous.connection.send({ kind: "replaced" });
				previous.connection.close();
			}
			return () => disconnect(machineId, connection);
		},
		isOnline: (machineId: MachineId) => slots.has(machineId),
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
			);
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
			return true;
		},
		drop: (machineId: MachineId) => {
			const slot = slots.get(machineId);
			if (slot === undefined) return;
			disconnect(machineId, slot.connection);
			slot.connection.abort();
		},
		dispatch: (
			{ machineId, machineName }: MachineHost,
			job: MachineJob,
			emit: (step: RunStep) => void,
			signal: AbortSignal,
		): Promise<{ reply: string }> =>
			new Promise((resolve, reject) => {
				void (async () => {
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
								throw new MachineOfflineError(machineName);
							}
							if (ready.kind === "not-ready") throw ready.error;
							const connection = ready.connection;
							const onAbort = () => {
								if (inFlight.delete(job.runId)) {
									connection.send({ kind: "cancel", runId: job.runId });
								}
								reject(signal.reason);
							};
							signal.addEventListener("abort", onAbort, { once: true });
							inFlight.set(job.runId, {
								machineId,
								connection,
								nextBatch: 0,
								emit,
								settle: (settlement) => {
									inFlight.delete(job.runId);
									signal.removeEventListener("abort", onAbort);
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
										default: {
											const _exhaustive: never = settlement;
											return _exhaustive;
										}
									}
								},
							});
							connection.send({ kind: "job", job });
							return;
						}
					} catch (error) {
						reject(error);
					}
				})();
			}),
		steps: (
			machineId: MachineId,
			runId: RunId,
			{ batch, steps }: MachineStepsRequest,
		): boolean => {
			const job = jobOf(machineId, runId);
			if (job === undefined) return false;
			if (batch < job.nextBatch) return true;
			job.nextBatch = batch + 1;
			for (const step of steps) job.emit(step);
			return true;
		},
		finish: (
			machineId: MachineId,
			runId: RunId,
			result: MachineResultRequest,
		): boolean => {
			const job = jobOf(machineId, runId);
			if (job === undefined) return false;
			job.settle(result);
			return true;
		},
	};
};
