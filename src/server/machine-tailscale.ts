import type { Context, Hono } from "hono";
import { z } from "zod";
import { MachineId, type UserId } from "../../packages/contract/src/ids.ts";
import { MachineToken } from "../../packages/contract/src/machine-api.ts";
import {
	type Machine,
	UpdateMachineTailscaleBindingRequest,
	webApi,
} from "../../packages/contract/src/web-api.ts";
import type { Logger } from "../runtime/log.ts";
import {
	type PeerIdentityResolver,
	TailscaleBindingMode,
	type TailscaleMachineBinding,
} from "../runtime/tailscale/index.ts";
import { fail, mount, notFound, unauthenticated, withBody } from "./http.ts";
import type { Sessions } from "./modules/accounts/index.ts";
import { hashToken } from "./modules/accounts/index.ts";
import type { MachineRecord, MachineStateRecord, Store } from "./store.ts";

const bearer = /^Bearer\s+(\S+)$/i;

export type RequestPeerInfo = Readonly<{
	remoteAddress: string | undefined;
	remotePort: number | undefined;
}>;

// Populated at the Node HTTP/HTTPS listener boundary from the kernel socket's
// remoteAddress / remotePort — never from HTTP headers.
export const requestPeerInfo = new WeakMap<Request, RequestPeerInfo>();

export type MachineTailscaleStore = {
	setMachineTailscaleBinding(input: {
		id: MachineId;
		ownerId: UserId;
		binding: TailscaleMachineBinding;
	}): Promise<MachineStateRecord | undefined>;
	bindMachineTailscaleNodeIfUnbound(input: {
		id: MachineId;
		stableId: string;
		nodeKey: string;
		boundAt: string;
	}): Promise<"bound" | "already_bound_same" | "conflict" | "not_found">;
};

export type MachineAuthStore = Pick<
	Store,
	"machineByToken" | "bindMachineTailscaleNodeIfUnbound"
>;

export type MachineFenceEvent = Readonly<{
	reason:
		| "tailscale_peer_unverified"
		| "tailscale_peer_unknown"
		| "tailscale_node_mismatch"
		| "tailscale_tofu_conflict";
	status: 403;
}>;

export const tailscaleBindingColumnSql =
	"tailscale_binding_mode, tailscale_stable_id, tailscale_node_key, tailscale_bound_at";

export const tailscaleBindingRowFields = {
	tailscale_binding_mode: z.string().nullable(),
	tailscale_stable_id: z.string().nullable(),
	tailscale_node_key: z.string().nullable(),
	tailscale_bound_at: z.string().nullable(),
};

type TailscaleBindingRow = {
	tailscale_binding_mode: string | null;
	tailscale_stable_id: string | null;
	tailscale_node_key: string | null;
	tailscale_bound_at: string | null;
};

export const parseTailscaleBindingFromRow = (
	row: TailscaleBindingRow,
): TailscaleMachineBinding | undefined => {
	const parsedMode =
		row.tailscale_binding_mode === null
			? undefined
			: TailscaleBindingMode.safeParse(row.tailscale_binding_mode).data;
	if (parsedMode !== "tofu" && parsedMode !== "manual") {
		return undefined;
	}
	return {
		mode: parsedMode,
		stableId: row.tailscale_stable_id,
		nodeKey: row.tailscale_node_key,
		boundAt: row.tailscale_bound_at,
	};
};

export const withTailscaleBinding = <T extends Record<string, unknown>>(
	base: T,
	row: TailscaleBindingRow,
): T & { tailscaleBinding?: TailscaleMachineBinding } => {
	const tailscaleBinding = parseTailscaleBindingFromRow(row);
	return tailscaleBinding === undefined ? base : { ...base, tailscaleBinding };
};

export const createMachineAuthenticator =
	({
		store,
		peerIdentityResolver,
		log,
		onFence,
	}: {
		store: MachineAuthStore;
		peerIdentityResolver?: PeerIdentityResolver;
		log?: Logger;
		onFence?: (event: MachineFenceEvent) => void;
	}) =>
	(
		handler: (
			c: Context,
			machine: MachineRecord,
			tokenHash: string,
		) => Response | Promise<Response>,
	) =>
	async (c: Context): Promise<Response> => {
		const token = MachineToken.safeParse(
			c.req.header("authorization")?.match(bearer)?.[1],
		);
		const tokenHash = token.success ? hashToken(token.data) : undefined;
		const machine =
			tokenHash === undefined
				? undefined
				: await store.machineByToken(tokenHash);
		if (tokenHash === undefined || machine === undefined) {
			return unauthenticated(c);
		}

		const binding = machine.tailscaleBinding;
		if (binding === undefined || binding.mode === "off") {
			return handler(c, machine, tokenHash);
		}

		if (peerIdentityResolver?.trustable !== true) {
			log?.warn("machine.tailscale_peer_unverified", {
				machineId: machine.id,
				mode: binding.mode,
				channel: peerIdentityResolver?.channel ?? "none",
			});
			onFence?.({ reason: "tailscale_peer_unverified", status: 403 });
			return fail(
				c,
				403,
				"forbidden_origin",
				"This machine requires verified Tailscale node identity, which is unavailable through a loopback reverse proxy.",
			);
		}

		const peerInfo = requestPeerInfo.get(c.req.raw);
		const peer = await peerIdentityResolver.resolve(
			peerInfo?.remoteAddress,
			peerInfo?.remotePort,
		);
		if (peer === undefined) {
			log?.warn("machine.tailscale_peer_unknown", {
				machineId: machine.id,
				mode: binding.mode,
				channel: peerIdentityResolver.channel,
			});
			onFence?.({ reason: "tailscale_peer_unknown", status: 403 });
			return fail(
				c,
				403,
				"forbidden_origin",
				"This machine requires a verified Tailscale peer identity, but the caller could not be identified on the Tailnet.",
			);
		}

		if (binding.mode === "manual" || binding.stableId !== null) {
			const stableMatch =
				binding.stableId !== null && peer.stableId === binding.stableId;
			const nodeKeyMatch =
				binding.nodeKey === null || peer.nodeKey === binding.nodeKey;
			if (!stableMatch || !nodeKeyMatch) {
				log?.warn("machine.tailscale_node_mismatch", {
					machineId: machine.id,
					mode: binding.mode,
					isTagged: peer.isTagged,
				});
				onFence?.({ reason: "tailscale_node_mismatch", status: 403 });
				return fail(
					c,
					403,
					"forbidden_origin",
					"This machine token is bound to a different Tailscale node.",
				);
			}
			return handler(c, machine, tokenHash);
		}

		const boundAt = new Date().toISOString();
		const outcome = await store.bindMachineTailscaleNodeIfUnbound({
			id: machine.id,
			stableId: peer.stableId,
			nodeKey: peer.nodeKey,
			boundAt,
		});
		if (outcome === "conflict" || outcome === "not_found") {
			log?.warn("machine.tailscale_node_mismatch", {
				machineId: machine.id,
				mode: binding.mode,
				outcome,
				isTagged: peer.isTagged,
			});
			onFence?.({
				reason:
					outcome === "conflict"
						? "tailscale_tofu_conflict"
						: "tailscale_node_mismatch",
				status: 403,
			});
			return fail(
				c,
				403,
				"forbidden_origin",
				"This machine token is bound to a different Tailscale node.",
			);
		}
		if (outcome === "bound") {
			log?.info("machine.tailscale_node_bound", {
				machineId: machine.id,
				mode: "tofu",
				isTagged: peer.isTagged,
			});
		}
		return handler(c, machine, tokenHash);
	};

export const mountMachineTailscaleBindingRoute = (
	app: Hono,
	{
		store,
		sessions,
		log,
		view,
	}: {
		store: Pick<Store, "setMachineTailscaleBinding">;
		sessions: Sessions;
		log: Logger;
		view: (machine: MachineStateRecord) => Machine;
	},
) => {
	mount(
		app,
		webApi.updateMachineTailscaleBinding,
		withBody(
			sessions.required,
			UpdateMachineTailscaleBindingRequest,
			async (c, body, user) => {
				const id = MachineId.safeParse(c.req.param("id"));
				if (!id.success) return notFound(c);
				if (
					body.mode === "manual" &&
					(body.stableId === undefined || body.stableId === null)
				) {
					return fail(
						c,
						400,
						"invalid_request",
						"Manual Tailscale node binding requires a non-empty stableId.",
					);
				}
				const nowIso = new Date().toISOString();
				let binding: TailscaleMachineBinding;
				if (body.mode === "off") {
					binding = {
						mode: "off",
						stableId: null,
						nodeKey: null,
						boundAt: null,
					};
				} else if (body.mode === "manual") {
					binding = {
						mode: "manual",
						stableId: body.stableId ?? null,
						nodeKey: body.nodeKey ?? null,
						boundAt: nowIso,
					};
				} else {
					const stableId = body.stableId ?? null;
					binding = {
						mode: "tofu",
						stableId,
						nodeKey: stableId === null ? null : (body.nodeKey ?? null),
						boundAt: stableId === null ? null : nowIso,
					};
				}
				const updated = await store.setMachineTailscaleBinding({
					id: id.data,
					ownerId: user.id,
					binding,
				});
				if (updated === undefined) return notFound(c);
				log.info("machine.tailscale_binding_updated", {
					machineId: updated.id,
					userId: user.id,
					mode: binding.mode,
					bound: binding.stableId !== null,
				});
				return c.json(view(updated) satisfies Machine, 200);
			},
		),
	);
};
