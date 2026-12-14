import type { MachineId } from "@pupa/contract/ids.ts";
import type { AgentPlacement, Machine } from "@pupa/contract/web-api.ts";
import type { MountName, WorkspaceBacking } from "@pupa/contract/workspaces.ts";
import type { Offers } from "../../mode.ts";

export const machineLabel = (
	machine: Machine,
	machines: readonly Machine[],
): string => {
	const peers = machines.filter(
		(other) => other.id !== machine.id && other.name === machine.name,
	);
	if (!peers.length) return machine.name;
	const short = machine.id.slice(-6);
	const tag = peers.some((peer) => peer.id.endsWith(short))
		? machine.id
		: short;
	return `${machine.name} · ${tag}`;
};

export type HostKey = "server" | MachineId;

export type Host = { kind: "server" } | { kind: "machine"; machine: Machine };

export const hostKey = (host: Host): HostKey => {
	switch (host.kind) {
		case "server":
			return "server";
		case "machine":
			return host.machine.id;
		default: {
			const _exhaustive: never = host;
			return _exhaustive;
		}
	}
};

export const chooseHost = ({
	picked,
	canUseServer,
	machines,
}: {
	picked: HostKey | null;
	canUseServer: boolean;
	machines: readonly Machine[];
}): Host | null => {
	if (picked === "server" && canUseServer) return { kind: "server" };
	const pickedMachine = machines.find((machine) => machine.id === picked);
	if (pickedMachine !== undefined) {
		return { kind: "machine", machine: pickedMachine };
	}
	if (canUseServer) return { kind: "server" };
	const fallback = machines.find((machine) => machine.online) ?? machines[0];
	return fallback === undefined ? null : { kind: "machine", machine: fallback };
};

export const placementOf = (
	host: Host,
	offers: Pick<Offers, "otherPeople">,
	consentedTo: MachineId | null,
): AgentPlacement | null => {
	switch (host.kind) {
		case "server":
			return { kind: "server" };
		case "machine":
			return !offers.otherPeople || consentedTo === host.machine.id
				? {
						kind: "machine",
						machineId: host.machine.id,
						acceptsRoomCommands: true,
					}
				: null;
		default: {
			const _exhaustive: never = host;
			return _exhaustive;
		}
	}
};

export const resolveWorkspaceBacking = (
	host: Host,
	selectedMount: MountName | null,
): WorkspaceBacking => {
	if (host.kind === "server" || selectedMount === null) {
		return { kind: "remote-desk" };
	}
	return host.machine.mounts.some((mount) => mount.name === selectedMount)
		? { kind: "host-mount", mountName: selectedMount }
		: { kind: "remote-desk" };
};
