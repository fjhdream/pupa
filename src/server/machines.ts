import type {
	MachineEvent,
	MachineJob,
	MachineResultRequest,
	MachineStepsRequest,
} from "../shared/api.ts";
import type { AgentHost, RunStep } from "../shared/events.ts";
import type { MachineId, RunId } from "../shared/ids.ts";
import { RunnerFailedError } from "./runner-failure.ts";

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

export type MachineHub = ReturnType<typeof createMachineHub>;

export const createMachineHub = () => {
	const connections = new Map<MachineId, MachineConnection>();
	const inFlight = new Map<RunId, InFlight>();

	const release = (connection: MachineConnection) => {
		for (const job of inFlight.values()) {
			if (job.connection === connection) {
				job.settle({ kind: "disconnected" });
			}
		}
	};

	const disconnect = (machineId: MachineId, connection: MachineConnection) => {
		if (connections.get(machineId) === connection)
			connections.delete(machineId);
		release(connection);
	};

	const jobOf = (machineId: MachineId, runId: RunId) => {
		const job = inFlight.get(runId);
		return job?.machineId === machineId ? job : undefined;
	};

	return {
		connect: (machineId: MachineId, connection: MachineConnection) => {
			const previous = connections.get(machineId);
			connections.set(machineId, connection);
			if (previous !== undefined) {
				release(previous);
				previous.send({ kind: "replaced" });
				previous.close();
			}
			return () => disconnect(machineId, connection);
		},
		isOnline: (machineId: MachineId) => connections.has(machineId),
		drop: (machineId: MachineId) => {
			const connection = connections.get(machineId);
			if (connection === undefined) return;
			disconnect(machineId, connection);
			connection.abort();
		},
		dispatch: (
			{ machineId, machineName }: MachineHost,
			job: MachineJob,
			emit: (step: RunStep) => void,
			signal: AbortSignal,
		): Promise<{ reply: string }> =>
			new Promise((resolve, reject) => {
				const connection = connections.get(machineId);
				if (connection === undefined) {
					reject(new MachineOfflineError(machineName));
					return;
				}
				if (signal.aborted) {
					reject(signal.reason);
					return;
				}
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
