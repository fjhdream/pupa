import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { Hono } from "hono";
import { z } from "zod";
import { MachineId, OrgId } from "../../packages/contract/src/ids.ts";
import {
	CreateDeliveryRequest,
	CreateMachineRequest,
	InviteToken,
	type OrgMember,
	type User,
} from "../../packages/contract/src/web-api.ts";
import { meshOrgId, normalizeMeshEmail } from "./identity.ts";
import { mountMeshArtifactRoutes } from "./web-api-artifacts.ts";
import {
	apiFail,
	ensureLocalMemberSeat,
	listAllProjectedDeliveries,
	loadProjectedDelivery,
	localUserOf,
	type MeshWebApiContext,
} from "./web-api-context.ts";
import { mountMeshRoomRoutes } from "./web-api-rooms.ts";

const connectPeerBodySchema = z.object({
	url: z.url({ protocol: /^https?$/ }),
});

function newPlaceholderMachineToken(): string {
	const chars =
		"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
	const bytes = crypto.getRandomValues(new Uint8Array(43));
	let suffix = "";
	for (const byte of bytes) {
		suffix += chars[byte % chars.length] ?? "a";
	}
	return `pmt_${suffix}`;
}

function collectMeshUsers(ctx: MeshWebApiContext): readonly User[] {
	const byId = new Map<string, User>();
	const me = localUserOf(ctx);
	byId.set(me.id, me);
	for (const peer of ctx.store.listPeers()) {
		if (!byId.has(peer.userId)) {
			byId.set(peer.userId, {
				id: peer.userId,
				email: normalizeMeshEmail(peer.userEmail, peer.machineName),
				displayName: peer.userDisplayName,
				isAdmin: false,
			});
		}
	}
	return [...byId.values()];
}

function staticMimeType(filePath: string): string {
	switch (extname(filePath).toLowerCase()) {
		case ".html":
			return "text/html; charset=utf-8";
		case ".js":
		case ".mjs":
			return "text/javascript; charset=utf-8";
		case ".css":
			return "text/css; charset=utf-8";
		case ".svg":
			return "image/svg+xml";
		case ".png":
			return "image/png";
		case ".webp":
			return "image/webp";
		case ".json":
			return "application/json; charset=utf-8";
		case ".ico":
			return "image/x-icon";
		default:
			return "application/octet-stream";
	}
}

function indexStaticFiles(webRoot: string): ReadonlyMap<string, string> {
	const files = new Map<string, string>();
	function walk(dir: string): void {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
			} else if (entry.isFile()) {
				const key = `/${relative(webRoot, full).split(sep).join("/")}`;
				files.set(key, full);
			}
		}
	}
	walk(webRoot);
	return files;
}

export function createMeshWebApp(
	ctx: MeshWebApiContext,
	options?: { readonly webRoot?: string },
): Hono {
	const app = new Hono();

	app.get("/api/session", (c) => {
		return c.json({
			state: "signed-in" as const,
			user: localUserOf(ctx),
			orgSignup: false,
		});
	});

	app.post("/api/logout", (c) => c.body(null, 204));

	app.get("/api/users", (c) => {
		return c.json({ users: collectMeshUsers(ctx) });
	});

	app.get("/api/orgs", (c) => {
		const identity = ctx.getLocalIdentity();
		return c.json({
			orgs: [
				{
					id: meshOrgId,
					name: identity.tailnetName.slice(0, 60) || "Tailscale 联机",
					role: "owner" as const,
					capabilities: [],
				},
			],
		});
	});

	app.get("/api/orgs/:orgId/deliveries", (c) => {
		const parsedOrg = OrgId.safeParse(c.req.param("orgId"));
		if (!parsedOrg.success || parsedOrg.data !== meshOrgId) {
			return apiFail(c, 404, "not_found", "找不到这个团队。");
		}
		const deliveries = listAllProjectedDeliveries(ctx).map(
			(item) => item.delivery,
		);
		return c.json({ deliveries });
	});

	app.post("/api/orgs/:orgId/deliveries", async (c) => {
		const parsedOrg = OrgId.safeParse(c.req.param("orgId"));
		if (!parsedOrg.success || parsedOrg.data !== meshOrgId) {
			return apiFail(c, 404, "not_found", "找不到这个团队。");
		}
		const raw = await c.req.text();
		const parsed = CreateDeliveryRequest.safeParse(
			raw.trim() === "" ? {} : JSON.parse(raw),
		);
		if (!parsed.success) {
			return apiFail(c, 400, "invalid_request", "请填写合法的交付标题。");
		}
		const forwarded = new Request(new URL("/api/deliveries", c.req.url), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(parsed.data),
		});
		return app.fetch(forwarded);
	});

	app.get("/api/orgs/:orgId/members", (c) => {
		const parsedOrg = OrgId.safeParse(c.req.param("orgId"));
		if (!parsedOrg.success || parsedOrg.data !== meshOrgId) {
			return apiFail(c, 404, "not_found", "找不到这个团队。");
		}
		const me = localUserOf(ctx);
		const members: OrgMember[] = collectMeshUsers(ctx).map((user) => ({
			id: user.id,
			displayName: user.displayName,
			email: user.email,
			role: user.id === me.id ? "owner" : "member",
		}));
		return c.json({ members });
	});

	app.get("/api/machines", (c) => {
		return c.json({ machines: ctx.listAllMachines() });
	});

	app.post("/api/machines", async (c) => {
		let rawBody: unknown;
		try {
			rawBody = await c.req.json();
		} catch (error) {
			void error;
			return apiFail(c, 400, "invalid_request", "请求体不是合法 JSON。");
		}
		const parsed = CreateMachineRequest.safeParse(rawBody);
		if (!parsed.success) {
			return apiFail(c, 400, "invalid_request", "请填写机器名称。");
		}
		// In Tailscale mesh mode, machines join automatically on the same Tailnet.
		// If the user enters a peer URL here, also trigger an immediate sync!
		const maybeUrl = URL.parse(parsed.data.name);
		if (
			maybeUrl !== null &&
			(maybeUrl.protocol === "http:" || maybeUrl.protocol === "https:")
		) {
			const peer = await ctx.connectPeerUrl(maybeUrl.origin);
			if (peer !== undefined) {
				const machine = ctx.getMachineById(peer.machineId);
				if (machine !== undefined) {
					return c.json({ machine, token: newPlaceholderMachineToken() }, 201);
				}
			}
		}
		return c.json(
			{
				machine: ctx.getLocalMachine(),
				token: newPlaceholderMachineToken(),
			},
			201,
		);
	});

	app.delete("/api/machines/:id", (c) => {
		const parsedId = MachineId.safeParse(c.req.param("id"));
		if (!parsedId.success) {
			return apiFail(c, 404, "not_found", "找不到这台机器。");
		}
		if (parsedId.data === ctx.getLocalMachine().id) {
			return apiFail(c, 409, "forbidden", "不能撤销当前正在运行的本机节点。");
		}
		const revoked = ctx.store.revokePeerByMachineId(parsedId.data);
		if (!revoked) {
			return apiFail(c, 404, "not_found", "找不到这台机器。");
		}
		return c.body(null, 204);
	});

	app.post("/api/machines/:id/reconnect", async (c) => {
		const parsedId = MachineId.safeParse(c.req.param("id"));
		if (!parsedId.success) {
			return apiFail(c, 404, "not_found", "找不到这台机器。");
		}
		if (parsedId.data === ctx.getLocalMachine().id) {
			await ctx.reprobeLocalPrograms();
		} else {
			await ctx.syncAllPeers();
		}
		return c.body(null, 204);
	});

	app.get("/api/invites/:token", (c) => {
		const parsedToken = InviteToken.safeParse(c.req.param("token"));
		if (!parsedToken.success) {
			return c.json({ state: "expired" as const });
		}
		const invite = ctx.store.getInvite(parsedToken.data);
		if (invite === undefined) {
			return c.json({ state: "expired" as const });
		}
		if (invite.usedAt !== null) {
			return c.json({ state: "accepted" as const });
		}
		if (Date.parse(invite.expiresAt) < Date.now()) {
			return c.json({ state: "expired" as const });
		}
		return c.json({
			state: "open" as const,
			email: normalizeMeshEmail(invite.email, "tailnet"),
			deliveryTitle: invite.deliveryTitle,
			inviterName: invite.inviterName,
			hasAccount: true,
		});
	});

	app.post("/api/invites/:token/accept", (c) => {
		const parsedToken = InviteToken.safeParse(c.req.param("token"));
		if (!parsedToken.success) {
			return apiFail(c, 404, "not_found", "邀请链接无效或已过期。");
		}
		const invite = ctx.store.getInvite(parsedToken.data);
		if (
			invite === undefined ||
			invite.usedAt !== null ||
			Date.parse(invite.expiresAt) < Date.now()
		) {
			return apiFail(c, 410, "invalid_request", "邀请链接已失效。");
		}
		const projected = loadProjectedDelivery(ctx, invite.deliveryId);
		if (projected === undefined) {
			return apiFail(c, 404, "not_found", "找不到对应交付。");
		}
		ensureLocalMemberSeat(ctx, invite.deliveryId, projected);
		ctx.store.markInviteUsed(parsedToken.data);
		return c.json({ deliveryId: invite.deliveryId });
	});

	app.get("/api/mesh/status", (c) => {
		return c.json(ctx.getMeshStatus());
	});

	app.post("/api/mesh/peers/connect", async (c) => {
		let rawBody: unknown;
		try {
			rawBody = await c.req.json();
		} catch (error) {
			void error;
			return apiFail(c, 400, "invalid_request", "请求体不是合法 JSON。");
		}
		const parsed = connectPeerBodySchema.safeParse(rawBody);
		if (!parsed.success) {
			return apiFail(c, 400, "invalid_request", "请提供合法的对端节点地址。");
		}
		const peer = await ctx.connectPeerUrl(new URL(parsed.data.url).origin);
		if (peer === undefined) {
			return apiFail(c, 502, "internal", "没能连接到目标 Tailscale 节点。");
		}
		return c.json({ peer }, 200);
	});

	mountMeshRoomRoutes(app, ctx);
	mountMeshArtifactRoutes(app, ctx);

	const webRoot = options?.webRoot;
	if (webRoot !== undefined && existsSync(join(webRoot, "index.html"))) {
		const staticFiles = indexStaticFiles(webRoot);
		const indexHtml = readFileSync(join(webRoot, "index.html"), "utf8");
		app.get("*", (c) => {
			if (c.req.path.startsWith("/api/") || c.req.path.startsWith("/mesh/")) {
				return apiFail(c, 404, "not_found", "找不到该接口。");
			}
			const filePath = staticFiles.get(c.req.path);
			if (filePath !== undefined && c.req.path !== "/index.html") {
				const bytes = readFileSync(filePath);
				return new Response(new Uint8Array(bytes), {
					status: 200,
					headers: {
						"content-type": staticMimeType(filePath),
						"cache-control": c.req.path.startsWith("/assets/")
							? "public, max-age=31536000, immutable"
							: "no-cache",
					},
				});
			}
			return c.html(indexHtml);
		});
	}

	return app;
}
