import type { RunnerKind } from "../../../../packages/contract/src/events.ts";
import type {
	MachineConnectionId,
	MachineId,
} from "../../../../packages/contract/src/ids.ts";
import {
	type Admission,
	admissionOf,
	checkingPrograms,
	offlinePrograms,
	programsFromReport,
} from "../../../../packages/contract/src/programs.ts";
import {
	type Version,
	versionOf,
} from "../../../../packages/contract/src/version.ts";
import type { MachinePrograms } from "../../../../packages/contract/src/web-api.ts";
import type { MachineStateRecord } from "../../store.ts";
import { createHolds } from "./holds.ts";
import type { RunContext } from "./run-context.ts";

export interface MachineView {
	online: boolean;
	programs: MachinePrograms;
}

/** Why a connection may no longer act for its machine. */
export type SessionLoss = "expired" | "replaced" | "revoked";

export function sessionLoss(
	machine: MachineStateRecord | undefined,
	connectionId: MachineConnectionId,
): SessionLoss | undefined {
	if (machine === undefined) return "revoked";
	if (machine.connectionId === connectionId) return undefined;
	return machine.connectionId === null ? "expired" : "replaced";
}

export interface MachinePresence {
	/** Counts an open pull until the returned function is called. */
	holdPull(connectionId: MachineConnectionId): () => void;
	hasOpenPull(connectionId: MachineConnectionId): boolean;
	isOnline(machine: MachineStateRecord | undefined, atMs?: number): boolean;
	/** Until when runs wait for this machine. 0 when they do not. */
	graceDeadlineMs(machine: MachineStateRecord | undefined): number;
	view(machine: MachineStateRecord): MachineView;
	/** Undefined while the connection is still the machine's current one. */
	lossOf(
		machineId: MachineId,
		connectionId: MachineConnectionId,
	): Promise<SessionLoss | undefined>;
	isMachineOnline(machineId: MachineId): Promise<boolean>;
	isMentionable(machineId: MachineId): Promise<boolean>;
	contractOf(machineId: MachineId): Promise<Version | undefined>;
	admission(
		machineId: MachineId,
		machineName: string,
		runner: RunnerKind,
	): Promise<Admission>;
}

export function createMachinePresence({
	store,
	graceMs,
	sandboxWakeMs,
	machineLeaseTtlMs,
	now,
}: Pick<
	RunContext,
	"store" | "graceMs" | "sandboxWakeMs" | "machineLeaseTtlMs" | "now"
>): MachinePresence {
	const openPulls = createHolds<MachineConnectionId>();

	function isOnline(
		machine: MachineStateRecord | undefined,
		atMs = now(),
	): boolean {
		if (machine === undefined || machine.connectionId === null) return false;
		if (openPulls.isHeld(machine.connectionId)) return true;
		if (machine.lastSeenAt === null) return false;
		return atMs - Date.parse(machine.lastSeenAt) < machineLeaseTtlMs;
	}

	function graceDeadlineMs(machine: MachineStateRecord | undefined): number {
		if (machine === undefined) return 0;
		const noted =
			machine.graceUntil === null ? 0 : Date.parse(machine.graceUntil);
		const sinceSeen =
			machine.lastSeenAt === null
				? 0
				: Date.parse(machine.lastSeenAt) + graceMs;
		const toWake =
			machine.sandbox === true && sandboxWakeMs > 0 ? now() + sandboxWakeMs : 0;
		return Math.max(noted, sinceSeen, toWake);
	}

	function isAwaited(machine: MachineStateRecord | undefined): boolean {
		return !isOnline(machine) && graceDeadlineMs(machine) > now();
	}

	function view(machine: MachineStateRecord): MachineView {
		if (!isOnline(machine)) {
			return { online: false, programs: offlinePrograms() };
		}
		return {
			online: true,
			programs:
				machine.programs === null
					? checkingPrograms()
					: programsFromReport(machine.programs, machine.contractVersion),
		};
	}

	return {
		holdPull: openPulls.hold,
		hasOpenPull: openPulls.isHeld,
		isOnline,
		graceDeadlineMs,
		view,
		lossOf: async (machineId, connectionId) =>
			sessionLoss(await store.machineState(machineId), connectionId),
		isMachineOnline: async (machineId) =>
			isOnline(await store.machineState(machineId)),
		isMentionable: async (machineId) =>
			isAwaited(await store.machineState(machineId)),
		contractOf: async (machineId) => {
			const machine = await store.machineState(machineId);
			if (!isOnline(machine) || machine?.contractVersion === null) {
				return undefined;
			}
			return versionOf(machine?.contractVersion);
		},
		admission: async (machineId, machineName, runner) => {
			const machine = await store.machineState(machineId);
			if (machine === undefined) {
				return admissionOf(
					machineName,
					runner,
					"revoked",
					offlinePrograms()[runner],
					false,
				);
			}
			const { online, programs } = view(machine);
			return admissionOf(
				machineName,
				runner,
				online ? "online" : "offline",
				programs[runner],
				isAwaited(machine),
			);
		},
	};
}
