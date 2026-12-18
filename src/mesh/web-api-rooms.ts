import type { Hono } from "hono";
import {
	applyContext,
	openingFocus,
} from "../../packages/contract/src/context.ts";
import {
	type AgentConfig,
	type AgentMember,
	type Message,
	modelsFor,
	type TimelineEvent,
} from "../../packages/contract/src/events.ts";
import {
	DeliveryId,
	newId,
	RunId,
	WorkspaceId,
} from "../../packages/contract/src/ids.ts";
import type { MessageImage } from "../../packages/contract/src/images.ts";
import { parseMentions } from "../../packages/contract/src/mentions.ts";
import {
	defaultAntigravityPermissions,
	defaultClaudePermissions,
	defaultCodexPermissions,
	defaultCursorPermissions,
} from "../../packages/contract/src/permissions.ts";
import {
	admissionOf,
	offlinePrograms,
} from "../../packages/contract/src/programs.ts";
import {
	AddAgentRequest,
	CreateDeliveryRequest,
	CreateInviteRequest,
	type InviteToken,
	messagePageSize,
	PatchContextRequest,
	PostMessageRequest,
	RequestWorkspaceSyncRequest,
	UpdateWorkspacePolicyRequest,
} from "../../packages/contract/src/web-api.ts";
import { deterministicHumanMemberId, handleForHuman } from "./identity.ts";
import {
	apiFail,
	ensureLocalMemberSeat,
	listAllProjectedDeliveries,
	loadProjectedDelivery,
	type MeshWebApiContext,
	newMeshInviteToken,
} from "./web-api-context.ts";

function buildAgentConfig(
	body: AddAgentRequest,
	machineName: string,
	workspaceId: WorkspaceId,
): AgentConfig {
	const workspace = {
		id: workspaceId,
		backing: body.workspace?.backing ?? { kind: "remote-desk" as const },
		syncMode: body.workspace?.syncMode ?? ("auto" as const),
	};
	if (body.host.kind !== "machine") {
		throw new Error("Tailscale 联机模式仅支持在机器上运行 Agent。");
	}
	const host = {
		kind: "machine" as const,
		machineId: body.host.machineId,
		machineName,
	};
	switch (body.runner) {
		case "claude-code":
			return {
				runner: "claude-code",
				model: body.model,
				host,
				permissions: body.permissions ?? defaultClaudePermissions,
				...("thinking" in body && body.thinking !== undefined
					? { thinking: body.thinking }
					: {}),
				workspace,
			};
		case "codex":
			return {
				runner: "codex",
				model: body.model,
				host,
				permissions: body.permissions ?? defaultCodexPermissions,
				...(body.thinking !== undefined ? { thinking: body.thinking } : {}),
				workspace,
			};
		case "cursor":
			return {
				runner: "cursor",
				model: body.model,
				host,
				permissions: body.permissions ?? defaultCursorPermissions,
				...(body.thinking !== undefined ? { thinking: body.thinking } : {}),
				workspace,
			};
		case "antigravity":
			return {
				runner: "antigravity",
				model: body.model,
				host,
				permissions: body.permissions ?? defaultAntigravityPermissions,
				...(body.thinking !== undefined ? { thinking: body.thinking } : {}),
				workspace,
			};
		default: {
			const unreachable: never = body;
			return unreachable;
		}
	}
}

function encodeSseEvent(event: TimelineEvent): string {
	return `id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function mountMeshRoomRoutes(app: Hono, ctx: MeshWebApiContext): void {
	app.get("/api/deliveries", (c) => {
		const deliveries = listAllProjectedDeliveries(ctx).map(
			(item) => item.delivery,
		);
		return c.json({ deliveries });
	});

	app.post("/api/deliveries", async (c) => {
		let rawBody: unknown;
		try {
			rawBody = await c.req.json();
		} catch (error) {
			void error;
			return apiFail(c, 400, "invalid_request", "请求体不是合法 JSON。");
		}
		const parsed = CreateDeliveryRequest.safeParse(rawBody);
		if (!parsed.success) {
			return apiFail(c, 400, "invalid_request", "请填写合法的交付标题。");
		}
		const identity = ctx.getLocalIdentity();
		const deliveryId = newId.delivery();
		const ownerId = deterministicHumanMemberId(deliveryId, identity.userId);
		const ownerHandle = handleForHuman(
			identity.userDisplayName,
			identity.userEmail,
			identity.userId,
		);
		const createdAt = new Date().toISOString();

		ctx.appendAndBroadcast(deliveryId, {
			kind: "delivery.created",
			delivery: {
				id: deliveryId,
				title: parsed.data.title,
				brief: parsed.data.brief,
				ownerId,
				ownerUserId: identity.userId,
				ownerHandle,
				ownerDisplayName: identity.userDisplayName,
				createdAt,
			},
		});

		const focus = openingFocus({
			title: parsed.data.title,
			brief: parsed.data.brief,
		});
		if (focus !== "") {
			ctx.appendAndBroadcast(deliveryId, {
				kind: "context.patched",
				authorId: ownerId,
				patches: [{ op: "set", field: "focus", value: focus }],
			});
		}

		const projected = loadProjectedDelivery(ctx, deliveryId);
		if (projected === undefined) {
			return apiFail(c, 500, "internal", "没能创建交付。");
		}
		return c.json(projected.delivery, 201);
	});

	app.get("/api/deliveries/:id/events", (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		if (!parsedId.success) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		const deliveryId = parsedId.data;
		const initial = loadProjectedDelivery(ctx, deliveryId);
		if (initial === undefined) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}

		const rawAfter =
			c.req.query("after") ?? c.req.header("last-event-id") ?? "0";
		const parsedAfter = Number(rawAfter);
		let sentSeq =
			Number.isSafeInteger(parsedAfter) && parsedAfter >= 0 ? parsedAfter : 0;
		let sentEvents = initial.events
			.slice(0, sentSeq)
			.map((e) => JSON.stringify(e));
		const encoder = new TextEncoder();

		let unsubscribe: (() => void) | undefined;
		let unregisterCloser: (() => void) | undefined;
		let heartbeat: ReturnType<typeof setInterval> | undefined;
		let closed = false;

		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				function write(chunk: string): void {
					if (closed) {
						return;
					}
					try {
						controller.enqueue(encoder.encode(chunk));
					} catch (error) {
						void error;
						cleanup();
					}
				}

				function cleanup(): void {
					if (closed) {
						return;
					}
					closed = true;
					if (heartbeat !== undefined) {
						clearInterval(heartbeat);
						heartbeat = undefined;
					}
					unsubscribe?.();
					unsubscribe = undefined;
					unregisterCloser?.();
					unregisterCloser = undefined;
					try {
						controller.close();
					} catch (error) {
						void error;
					}
				}

				unregisterCloser = ctx.broadcaster.registerCloser(cleanup);

				function flushEvents(): void {
					const current = loadProjectedDelivery(ctx, deliveryId);
					if (current === undefined) {
						cleanup();
						return;
					}
					const serialized = current.events.map((e) => JSON.stringify(e));
					let prefixMatches = serialized.length >= sentEvents.length;
					if (prefixMatches) {
						for (let idx = 0; idx < sentEvents.length; idx += 1) {
							if (serialized[idx] !== sentEvents[idx]) {
								prefixMatches = false;
								break;
							}
						}
					}
					if (!prefixMatches) {
						// Partition merge reordered earlier HLC ops: reset client state
						// and stream the canonical converged sequence from seq = 1.
						write(`event: reset\ndata: ${current.events.length}\n\n`);
						sentSeq = 0;
						sentEvents = [];
					}
					for (let idx = sentSeq; idx < current.events.length; idx += 1) {
						const event = current.events[idx];
						const raw = serialized[idx];
						if (event === undefined || raw === undefined) {
							continue;
						}
						write(encodeSseEvent(event));
						sentSeq = event.seq;
						sentEvents.push(raw);
					}
				}

				write(`event: history\ndata: ${initial.events.length}\n\n`);
				flushEvents();

				unsubscribe = ctx.broadcaster.subscribe(deliveryId, flushEvents);
				heartbeat = setInterval(() => {
					write(": keep-alive\n\n");
				}, 20_000);
				heartbeat.unref();

				c.req.raw.signal.addEventListener("abort", cleanup);
			},
			cancel() {
				closed = true;
				if (heartbeat !== undefined) {
					clearInterval(heartbeat);
					heartbeat = undefined;
				}
				unsubscribe?.();
				unsubscribe = undefined;
			},
		});

		return new Response(stream, {
			headers: {
				"content-type": "text/event-stream; charset=utf-8",
				"cache-control": "no-cache",
				connection: "keep-alive",
			},
		});
	});

	app.get("/api/deliveries/:id/messages", (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		if (!parsedId.success) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		const projected = loadProjectedDelivery(ctx, parsedId.data);
		if (projected === undefined) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		const fromSeq = Number(c.req.query("from") ?? "1");
		const toSeq = Number(c.req.query("to") ?? String(projected.events.length));
		const messages = projected.events
			.filter(
				(event): event is Extract<TimelineEvent, { kind: "message.posted" }> =>
					event.kind === "message.posted" &&
					event.seq >= fromSeq &&
					event.seq <= toSeq,
			)
			.slice(0, messagePageSize)
			.map((event) => ({ seq: event.seq, message: event.message }));
		return c.json({ messages });
	});

	app.get("/api/deliveries/:id/steps", (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		if (!parsedId.success) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		const projected = loadProjectedDelivery(ctx, parsedId.data);
		if (projected === undefined) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		const runIdFilter = c.req.query("runId");
		const fromSeq = Number(c.req.query("from") ?? "1");
		const toSeq = Number(c.req.query("to") ?? String(projected.events.length));
		const steps = projected.events
			.filter(
				(event): event is Extract<TimelineEvent, { kind: "run.progress" }> =>
					event.kind === "run.progress" &&
					event.seq >= fromSeq &&
					event.seq <= toSeq &&
					(runIdFilter === undefined || event.runId === runIdFilter),
			)
			.slice(0, messagePageSize)
			.map((event) => ({
				seq: event.seq,
				runId: event.runId,
				step: event.step,
			}));
		return c.json({ steps });
	});

	app.post("/api/deliveries/:id/agents", async (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		if (!parsedId.success) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		const projected = loadProjectedDelivery(ctx, parsedId.data);
		if (projected === undefined) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		let rawBody: unknown;
		try {
			rawBody = await c.req.json();
		} catch (error) {
			void error;
			return apiFail(c, 400, "invalid_request", "请求体不是合法 JSON。");
		}
		const parsed = AddAgentRequest.safeParse(rawBody);
		if (!parsed.success) {
			return apiFail(c, 400, "invalid_request", "Agent 配置不合法。");
		}
		if (parsed.data.host.kind !== "machine") {
			return apiFail(
				c,
				403,
				"forbidden",
				"Tailscale 联机模式没有独立中央服务器，请选择一台在线机器。",
			);
		}
		const machine = ctx.getMachineById(parsed.data.host.machineId);
		if (machine === undefined) {
			return apiFail(c, 404, "not_found", "找不到目标机器。");
		}
		const { runner, model } = parsed.data;
		const program = machine.programs[runner];
		if (
			!modelsFor(
				runner,
				program.state === "ready" ? program.models : undefined,
			).includes(model)
		) {
			return apiFail(
				c,
				409,
				"program_not_ready",
				"所选机器已不提供这个模型。请重新选择模型。",
			);
		}
		if (
			projected.state.members.some(
				(member) => member.handle === parsed.data.handle,
			)
		) {
			return apiFail(
				c,
				409,
				"handle_taken",
				`提及名 @${parsed.data.handle} 已被使用。`,
			);
		}

		ensureLocalMemberSeat(ctx, parsedId.data, projected);
		const memberId = newId.member();
		const workspaceId = newId.workspace();
		const agentMember: AgentMember = {
			id: memberId,
			kind: "agent",
			handle: parsed.data.handle,
			displayName: parsed.data.displayName,
			agent: buildAgentConfig(parsed.data, machine.name, workspaceId),
		};
		ctx.appendAndBroadcast(parsedId.data, {
			kind: "member.joined",
			member: agentMember,
		});
		return c.json({ memberId }, 201);
	});

	app.get("/api/deliveries/:id/agent-readiness", (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		if (!parsedId.success) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		const projected = loadProjectedDelivery(ctx, parsedId.data);
		if (projected === undefined) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		const blocked: Array<{
			readonly memberId: string;
			readonly state: "revoked" | "offline" | "checking" | "not-ready";
			readonly machineName: string;
			readonly runner: AgentConfig["runner"];
			readonly problem?: string;
			readonly hint: string;
		}> = [];

		for (const member of projected.state.members) {
			if (member.kind !== "agent" || member.agent.host.kind !== "machine") {
				continue;
			}
			const { machineId, machineName } = member.agent.host;
			const machine = ctx.getMachineById(machineId);
			const runner = member.agent.runner;
			const admission =
				machine === undefined
					? admissionOf(
							machineName,
							runner,
							"offline",
							offlinePrograms()[runner],
							false,
						)
					: admissionOf(
							machine.name,
							runner,
							machine.online ? "online" : "offline",
							machine.programs[runner],
							false,
						);
			if (admission.kind !== "ready") {
				blocked.push({
					memberId: member.id,
					state: admission.kind,
					machineName: machine?.name ?? machineName,
					runner,
					...(admission.problem !== undefined
						? { problem: admission.problem }
						: {}),
					hint: admission.hint,
				});
			}
		}

		return c.json({ blocked });
	});

	app.post("/api/deliveries/:id/messages", async (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		if (!parsedId.success) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		const initial = loadProjectedDelivery(ctx, parsedId.data);
		if (initial === undefined) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		let rawBody: unknown;
		try {
			rawBody = await c.req.json();
		} catch (error) {
			void error;
			return apiFail(c, 400, "invalid_request", "请求体不是合法 JSON。");
		}
		const parsed = PostMessageRequest.safeParse(rawBody);
		if (!parsed.success) {
			return apiFail(c, 400, "invalid_request", "消息内容不能为空。");
		}

		const { member, projected } = ensureLocalMemberSeat(
			ctx,
			parsedId.data,
			initial,
		);
		if (parsed.data.clientMessageId !== undefined) {
			const existing = projected.clientMessageIndex.get(
				`${member.id}:${parsed.data.clientMessageId}`,
			);
			if (existing !== undefined) {
				return c.json({ messageId: existing }, 201);
			}
		}

		const requestedImageIds = [
			...(parsed.data.images ?? []),
			...(parsed.data.reusedImages ?? []),
		];
		const messageImages: MessageImage[] = [];
		const imageBlobs: Array<{
			readonly imageId: MessageImage["id"];
			readonly sha256: ReturnType<typeof ctx.store.putBlob>["sha256"];
		}> = [];

		for (const imageId of requestedImageIds) {
			const stored = ctx.store.getImage(parsedId.data, imageId);
			if (stored === undefined) {
				return apiFail(c, 400, "invalid_request", "找不到对应的附件。");
			}
			messageImages.push({
				id: stored.imageId,
				name: stored.filename,
				mediaType: stored.mediaType,
				bytes: stored.bytes,
			});
			imageBlobs.push({
				imageId: stored.imageId,
				sha256: stored.sha256,
			});
		}

		const mentions = parseMentions(parsed.data.body, projected.state.members);
		const messageId = newId.message();
		const message: Message = {
			id: messageId,
			authorId: member.id,
			body: parsed.data.body,
			mentions,
			...(messageImages.length > 0 ? { images: messageImages } : {}),
		};
		ctx.appendAndBroadcast(parsedId.data, {
			kind: "message.posted",
			message,
			...(parsed.data.clientMessageId !== undefined
				? { clientMessageId: parsed.data.clientMessageId }
				: {}),
			...(imageBlobs.length > 0 ? { imageBlobs } : {}),
		});

		const thinkingByAgent = new Map(
			(parsed.data.thinking ?? []).map((entry) => [
				entry.agentId,
				entry.thinking,
			]),
		);

		for (const mentionedId of mentions) {
			const target = projected.state.members.find(
				(candidate) => candidate.id === mentionedId,
			);
			if (target?.kind !== "agent") {
				continue;
			}
			const overrideThinking = thinkingByAgent.get(target.id);
			ctx.appendAndBroadcast(parsedId.data, {
				kind: "run.queued",
				run: {
					id: newId.run(),
					agentId: target.id,
					triggerMessageId: messageId,
					...(overrideThinking !== undefined
						? { thinking: overrideThinking }
						: {}),
					...(parsed.data.sync !== undefined ? { sync: parsed.data.sync } : {}),
				},
			});
		}

		return c.json({ messageId }, 201);
	});

	app.post("/api/deliveries/:id/runs/:runId/cancel", (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		const parsedRunId = RunId.safeParse(c.req.param("runId"));
		if (!parsedId.success || !parsedRunId.success) {
			return apiFail(c, 404, "not_found", "找不到这次运行。");
		}
		const projected = loadProjectedDelivery(ctx, parsedId.data);
		if (
			projected === undefined ||
			!projected.state.runs.has(parsedRunId.data)
		) {
			return apiFail(c, 404, "not_found", "找不到这次运行。");
		}
		const { member } = ensureLocalMemberSeat(ctx, parsedId.data, projected);
		ctx.appendAndBroadcast(parsedId.data, {
			kind: "run.cancel_requested",
			runId: parsedRunId.data,
			requestedBy: member.id,
		});
		return c.body(null, 204);
	});

	app.post("/api/deliveries/:id/runs/:runId/retry", (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		const parsedRunId = RunId.safeParse(c.req.param("runId"));
		if (!parsedId.success || !parsedRunId.success) {
			return apiFail(c, 404, "not_found", "找不到这次运行。");
		}
		const projected = loadProjectedDelivery(ctx, parsedId.data);
		const run = projected?.state.runs.get(parsedRunId.data);
		if (projected === undefined || run === undefined) {
			return apiFail(c, 404, "not_found", "找不到这次运行。");
		}
		ensureLocalMemberSeat(ctx, parsedId.data, projected);
		ctx.appendAndBroadcast(parsedId.data, {
			kind: "run.queued",
			run: {
				id: newId.run(),
				agentId: run.agentId,
				triggerMessageId: run.triggerMessageId,
				...(run.thinking !== undefined ? { thinking: run.thinking } : {}),
				...(run.sync !== undefined ? { sync: run.sync } : {}),
			},
		});
		return c.body(null, 204);
	});

	app.post("/api/deliveries/:id/context", async (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		if (!parsedId.success) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		const initial = loadProjectedDelivery(ctx, parsedId.data);
		if (initial === undefined) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		let rawBody: unknown;
		try {
			rawBody = await c.req.json();
		} catch (error) {
			void error;
			return apiFail(c, 400, "invalid_request", "请求体不是合法 JSON。");
		}
		const parsed = PatchContextRequest.safeParse(rawBody);
		if (!parsed.success) {
			return apiFail(c, 400, "invalid_request", "共享约定修改不合法。");
		}
		const { member, projected } = ensureLocalMemberSeat(
			ctx,
			parsedId.data,
			initial,
		);
		const applied = applyContext(projected.state.context, parsed.data.patches);
		if (!applied.ok) {
			return apiFail(c, 400, "invalid_request", applied.reason);
		}
		ctx.appendAndBroadcast(parsedId.data, {
			kind: "context.patched",
			authorId: member.id,
			patches: parsed.data.patches,
		});
		return c.body(null, 204);
	});

	app.post("/api/deliveries/:id/workspaces/:workspaceId/policy", async (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		const parsedWsId = WorkspaceId.safeParse(c.req.param("workspaceId"));
		if (!parsedId.success || !parsedWsId.success) {
			return apiFail(c, 404, "not_found", "找不到该工作区。");
		}
		const projected = loadProjectedDelivery(ctx, parsedId.data);
		const ws = projected?.state.workspaces.get(parsedWsId.data);
		if (projected === undefined || ws === undefined) {
			return apiFail(c, 404, "not_found", "找不到该工作区。");
		}
		let rawBody: unknown;
		try {
			rawBody = await c.req.json();
		} catch (error) {
			void error;
			return apiFail(c, 400, "invalid_request", "请求体不是合法 JSON。");
		}
		const parsed = UpdateWorkspacePolicyRequest.safeParse(rawBody);
		if (!parsed.success) {
			return apiFail(c, 400, "invalid_request", "同步策略不合法。");
		}
		ctx.appendAndBroadcast(parsedId.data, {
			kind: "workspace.updated",
			workspaceId: ws.id,
			memberId: ws.memberId,
			backing: ws.backing,
			syncMode: parsed.data.syncMode,
			remoteRevision: ws.remoteRevision,
			lastSyncedAt: ws.lastSyncedAt,
		});
		return c.json({
			workspaceId: ws.id,
			syncMode: parsed.data.syncMode,
		});
	});

	app.post("/api/deliveries/:id/workspaces/:workspaceId/sync", async (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		const parsedWsId = WorkspaceId.safeParse(c.req.param("workspaceId"));
		if (!parsedId.success || !parsedWsId.success) {
			return apiFail(c, 404, "not_found", "找不到该工作区。");
		}
		const projected = loadProjectedDelivery(ctx, parsedId.data);
		const ws = projected?.state.workspaces.get(parsedWsId.data);
		if (projected === undefined || ws === undefined) {
			return apiFail(c, 404, "not_found", "找不到该工作区。");
		}
		let rawBody: unknown;
		try {
			rawBody = await c.req.json();
		} catch (error) {
			void error;
			return apiFail(c, 400, "invalid_request", "请求体不是合法 JSON。");
		}
		const parsed = RequestWorkspaceSyncRequest.safeParse(rawBody);
		if (!parsed.success) {
			return apiFail(c, 400, "invalid_request", "同步请求不合法。");
		}
		await ctx.syncAllPeers();
		const nextRevision = ws.remoteRevision + 1;
		ctx.appendAndBroadcast(parsedId.data, {
			kind: "workspace.updated",
			workspaceId: ws.id,
			memberId: ws.memberId,
			backing: ws.backing,
			syncMode: ws.syncMode,
			remoteRevision: nextRevision,
			lastSyncedAt: new Date().toISOString(),
		});
		return c.json({
			syncId: newId.workspaceSync(),
			status: "completed" as const,
			remoteRevision: nextRevision,
		});
	});

	app.post("/api/deliveries/:id/invites", async (c) => {
		const parsedId = DeliveryId.safeParse(c.req.param("id"));
		if (!parsedId.success) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		const projected = loadProjectedDelivery(ctx, parsedId.data);
		if (projected === undefined) {
			return apiFail(c, 404, "not_found", "找不到这份交付。");
		}
		let rawBody: unknown;
		try {
			rawBody = await c.req.json();
		} catch (error) {
			void error;
			return apiFail(c, 400, "invalid_request", "请求体不是合法 JSON。");
		}
		const parsed = CreateInviteRequest.safeParse(rawBody);
		if (!parsed.success) {
			return apiFail(c, 400, "invalid_request", "请填写合法邮箱。");
		}
		const identity = ctx.getLocalIdentity();
		const createdAt = new Date().toISOString();
		const expiresAt = new Date(
			Date.now() + 7 * 24 * 60 * 60 * 1000,
		).toISOString();
		const token = newMeshInviteToken() as InviteToken;
		ctx.store.createInvite({
			token,
			deliveryId: parsedId.data,
			deliveryTitle: projected.delivery.title,
			inviterName: identity.userDisplayName,
			email: parsed.data.email,
			createdAt,
			expiresAt,
		});
		return c.json({ token, email: parsed.data.email, expiresAt }, 201);
	});
}
