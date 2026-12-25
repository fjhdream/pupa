import type { MachineId } from "@pupa/contract/ids.ts";
import type { AgentPlacement, Machine } from "@pupa/contract/web-api.ts";
import type { MountName, WorkspaceBacking } from "@pupa/contract/workspaces.ts";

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

export type HostKey = "server" | "sandbox" | MachineId;

export type Host =
	| { kind: "server" }
	| { kind: "sandbox" }
	| { kind: "machine"; machine: Machine };

export const hostKey = (host: Host): HostKey => {
	switch (host.kind) {
		case "server":
		case "sandbox":
			return host.kind;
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
	canUseSandbox = false,
	machines,
}: {
	picked: HostKey | null;
	canUseServer: boolean;
	canUseSandbox?: boolean;
	machines: readonly Machine[];
}): Host | null => {
	if (picked === "server" && canUseServer) return { kind: "server" };
	if (picked === "sandbox" && canUseSandbox) return { kind: "sandbox" };
	const pickedMachine = machines.find((machine) => machine.id === picked);
	if (pickedMachine !== undefined) {
		return { kind: "machine", machine: pickedMachine };
	}
	if (picked !== null) return null;
	if (canUseServer) return { kind: "server" };
	const online = machines.find((machine) => machine.online);
	if (online !== undefined) return { kind: "machine", machine: online };
	if (canUseSandbox) return { kind: "sandbox" };
	const [first] = machines;
	return first === undefined ? null : { kind: "machine", machine: first };
};

export const placementOf = (
	host: Host,
	consentedTo: MachineId | null,
): AgentPlacement | null => {
	switch (host.kind) {
		case "server":
		case "sandbox":
			return { kind: host.kind };
		case "machine":
			return consentedTo === host.machine.id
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
): WorkspaceBacking | null => {
	if (selectedMount === null) return { kind: "remote-desk" };
	return host.kind === "machine" &&
		host.machine.mounts.some((mount) => mount.name === selectedMount)
		? { kind: "host-mount", mountName: selectedMount }
		: null;
};
