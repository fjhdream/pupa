import type { MachineTailscaleStore } from "./machine-tailscale.ts";
import {
	MachineRow,
	MachineStateRow,
	machineColumns,
	machineStateColumns,
} from "./modules/runs/index.ts";
import type { StoreSql } from "./store.ts";

export const machineTailscaleStoreOver = ({
	one,
	changed,
}: StoreSql): MachineTailscaleStore => ({
	setMachineTailscaleBinding: ({ id, ownerId, binding }) => {
		const clear = binding.mode === "off";
		return one(
			`UPDATE machines
			SET tailscale_binding_mode = $3,
				tailscale_stable_id = $4,
				tailscale_node_key = $5,
				tailscale_bound_at = $6
			WHERE id = $1 AND owner_id = $2 AND revoked_at IS NULL
			RETURNING ${machineStateColumns}`,
			[
				id,
				ownerId,
				clear ? null : binding.mode,
				clear ? null : binding.stableId,
				clear ? null : binding.nodeKey,
				clear ? null : binding.boundAt,
			],
			(row) => MachineStateRow.parse(row),
		);
	},
	bindMachineTailscaleNodeIfUnbound: async ({
		id,
		stableId,
		nodeKey,
		boundAt,
	}) => {
		const bound = await changed(
			`UPDATE machines
			SET tailscale_stable_id = $2,
				tailscale_node_key = $3,
				tailscale_bound_at = $4
			WHERE id = $1
			  AND revoked_at IS NULL
			  AND tailscale_binding_mode = 'tofu'
			  AND tailscale_stable_id IS NULL`,
			[id, stableId, nodeKey, boundAt],
		);
		if (bound) return "bound";
		const current = await one(
			`SELECT ${machineColumns} FROM machines WHERE id = $1 AND revoked_at IS NULL`,
			[id],
			(row) => MachineRow.parse(row),
		);
		if (current === undefined) return "not_found";
		if (
			current.tailscaleBinding?.mode === "tofu" &&
			current.tailscaleBinding.stableId === stableId &&
			(current.tailscaleBinding.nodeKey === null ||
				current.tailscaleBinding.nodeKey === nodeKey)
		) {
			return "already_bound_same";
		}
		return "conflict";
	},
});
