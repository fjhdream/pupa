import type { MachineId, RunId } from "../../packages/contract/src/ids.ts";
import type {
	MachineCommandAnswer,
	MachineCommandRequest,
} from "../../packages/contract/src/machine-api.ts";
import type { Logger } from "../runtime/log.ts";
import {
	askOwner,
	continuingRun,
	isWithItsRun,
	type Rooms,
} from "./modules/rooms/index.ts";
import type { MachineRecord, Store } from "./store.ts";

export interface OwnerCommands {
	// Undefined when the run is no longer this machine's to act for.
	ask(
		machine: MachineRecord,
		runId: RunId,
		request: MachineCommandRequest,
	): Promise<MachineCommandAnswer["answer"] | undefined>;
	// Queues the runs that computers which are back still owe to a yes.
	queueOwed(machineId?: MachineId): Promise<void>;
}

export function createOwnerCommands({
	store,
	rooms,
	log,
	holdMs,
	isMachineOnline,
	now,
}: {
	store: Pick<
		Store,
		| "durableRun"
		| "machineAutoApprove"
		| "owedCommandRuns"
		| "recordDurableRunSteps"
		| "settleOwedCommandRun"
	>;
	rooms: Rooms;
	log: Logger;
	holdMs: number;
	isMachineOnline: (machineId: MachineId) => Promise<boolean>;
	now: () => number;
}): OwnerCommands {
	return {
		ask: async (machine, runId, { command, epoch }) => {
			const run = await store.durableRun(runId);
			if (
				run === undefined ||
				epoch === undefined ||
				run.machineId !== machine.id ||
				run.leaseEpoch !== epoch
			) {
				return undefined;
			}
			const decided = await rooms.withRoom(run.deliveryId, (room) =>
				room.transaction(async () => {
					const nowMs = now();
					// No steps to record: this locks the run and checks its lease the
					// way a step report does.
					const held = await store.recordDurableRunSteps({
						runId,
						epoch,
						batch: undefined,
						count: 0,
						maxSteps: Number.MAX_SAFE_INTEGER,
						updatedAt: new Date(nowMs).toISOString(),
					});
					if (held.kind === "fenced") return undefined;
					const owner =
						machine.sandbox === true
							? undefined
							: room
									.state()
									.members.find(
										(member) =>
											member.kind === "human" &&
											member.userId === machine.ownerId,
									);
					// Read again under lock: the owner may have switched it off while
					// this request waited for the room.
					const autoApprove =
						owner !== undefined && (await store.machineAutoApprove(machine.id));
					const decision = askOwner(room.state(), runId, command, owner?.id, {
						nowMs,
						holdMs,
						autoApprove,
					});
					await room.append(decision.events);
					for (const event of decision.events) {
						if (event.kind !== "command.claimed") continue;
						await store.settleOwedCommandRun(event.commandId);
					}
					return decision;
				}),
			);
			// The command's text may hold a secret, so only its id is logged.
			for (const { kind } of decided?.events ?? []) {
				log.info(kind, {
					deliveryId: run.deliveryId,
					runId,
					commandId: command.id,
				});
			}
			return decided?.answer;
		},
		queueOwed: async (machineId) => {
			for (const owed of await store.owedCommandRuns(machineId)) {
				if (!(await isMachineOnline(owed.machineId))) continue;
				try {
					await rooms.withRoom(owed.deliveryId, (room) =>
						room.transaction(async () => {
							if (isWithItsRun(room.state(), owed.commandId)) return;
							await room.append((state) =>
								continuingRun(state, owed.commandId),
							);
							await store.settleOwedCommandRun(owed.commandId);
						}),
					);
				} catch (error) {
					// The next sweep tries again. A machine still has to register.
					log.error("command.run_not_queued", {
						deliveryId: owed.deliveryId,
						commandId: owed.commandId,
						error,
					});
				}
			}
		},
	};
}
