import type {
	MachineEvent,
	MachineJob,
	MachineResultRequest,
} from "../shared/api.ts";
import type { RunStep } from "../shared/events.ts";
import type { MachineId, RunId } from "../shared/ids.ts";

export const machineOffline =
	"The machine this agent runs on is not connected. Start the Pupa machine program there with its token, then mention the agent again.";
export const machineDisconnected =
	"The agent's machine disconnected before the run finished. Mention the agent again to retry.";

export type MachineConnection = {
	send(event: MachineEvent): void;
	close(): void;
};

type InFlight = {
	machineId: MachineId;
	connection: MachineConnection;
	emit: (step: RunStep) => void;
	settle: (result: MachineResultRequest) => void;
};

export type MachineHub = ReturnType<typeof createMachineHub>;

export const createMachineHub = () => {
	const connections = new Map<MachineId, MachineConnection>();
	const inFlight = new Map<RunId, InFlight>();

	const release = (connection: MachineConnection) => {
		for (const job of inFlight.values()) {
			if (job.connection === connection) {
				job.settle({ kind: "failed", error: machineDisconnected });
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
				previous.close();
			}
			return () => disconnect(machineId, connection);
		},
		isOnline: (machineId: MachineId) => connections.has(machineId),
		drop: (machineId: MachineId) => {
			const connection = connections.get(machineId);
			if (connection === undefined) return;
			disconnect(machineId, connection);
			connection.close();
		},
		dispatch: (
			machineId: MachineId,
			job: MachineJob,
			emit: (step: RunStep) => void,
			signal: AbortSignal,
		): Promise<{ reply: string }> =>
			new Promise((resolve, reject) => {
				const connection = connections.get(machineId);
				if (connection === undefined) {
					reject(new Error(machineOffline));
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
					emit,
					settle: (result) => {
						inFlight.delete(job.runId);
						signal.removeEventListener("abort", onAbort);
						switch (result.kind) {
							case "replied":
								resolve({ reply: result.reply });
								return;
							case "failed":
								reject(new Error(result.error));
								return;
							default: {
								const _exhaustive: never = result;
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
			steps: readonly RunStep[],
		): boolean => {
			const job = jobOf(machineId, runId);
			if (job === undefined) return false;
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
