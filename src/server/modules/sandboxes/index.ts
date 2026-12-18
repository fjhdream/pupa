import type { MachineRecord } from "../../store.ts";

export interface SandboxKeeper {
	register(machine: MachineRecord): Promise<void>;
	kick(): void;
}
