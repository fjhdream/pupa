import type { Context, Hono } from "hono";
import type { z } from "zod";
import type { Member } from "../../../../../packages/contract/src/events.ts";
import {
	CheckId,
	newId,
	RunId,
} from "../../../../../packages/contract/src/ids.ts";
import { may, policy } from "../../../../../packages/contract/src/orgs.ts";
import {
	admissionOf,
	blocksMention,
	offlinePrograms,
} from "../../../../../packages/contract/src/programs.ts";
import { followUpRun } from "../../../../../packages/contract/src/room.ts";
import { offersThinking } from "../../../../../packages/contract/src/thinking.ts";
import { contextSequenceHeader } from "../../../../../packages/contract/src/version.ts";
import {
	AddAgentRequest,
	type AddAgentResponse,
	type AgentReadinessList,
	CreateDeliveryRequest,
	DecideCheckRequest,
	type DeliveryList,
	PatchContextRequest,
	webApi,
} from "../../../../../packages/contract/src/web-api.ts";
import type { Callers } from "../../../callers.ts";
import type { EventStream } from "../../../event-stream.ts";
import { fail, mount, notFound, refuse, withBody } from "../../../http.ts";
import { timeSpan } from "../../../timing.ts";
import type { Sessions } from "../../accounts/index.ts";
import type { ObjectStore } from "../../images/index.ts";
import type { DurableRunCoordinator } from "../../runs/index.ts";
import type { SandboxKeeper } from "../../sandboxes/index.ts";
import { admissionsAndContractsOf } from "../agent-admissions.ts";
import { readinessOf } from "../agent-readiness.ts";
import { decideCheck } from "../checks.ts";
import { patchContext } from "../context-decisions.ts";
import { yesForRetry } from "../owner-commands.ts";
import { addAgent } from "../placement.ts";
import type { CreatedDelivery, Rooms } from "../rooms.ts";
import type { RoomsStore } from "../store.ts";
import { readSeatedIn, seatedIn } from "./gates.ts";
import { historyRoutes } from "./history.ts";
import { imageRoutes } from "./images.ts";
import { messageRoutes } from "./messages.ts";

export const answerCreated = (c: Context, created: CreatedDelivery) =>
	created.ok ? c.json(created.delivery, 201) : refuse(c, created.rejection);

export const deliveryRoutes = (
	app: Hono,
	{
		store,
		rooms,
		sessions,
		coordinator,
		eventStream,
		objectStore,
		heartbeatMs,
		closing,
		dataDir,
		callers,
		sandboxes,
	}: {
		store: RoomsStore;
		rooms: Rooms;
		sessions: Sessions;
		callers: Callers;
		coordinator: DurableRunCoordinator;
		eventStream: EventStream;
		objectStore: ObjectStore;
		heartbeatMs: number;
		closing: AbortSignal;
		dataDir: string;
		sandboxes?: SandboxKeeper;
	},
) => {
	const wakesSandboxes = sandboxes !== undefined;
	const readSeated = readSeatedIn({ store, sessions });
	const seated = seatedIn({ rooms, sessions });

	function admissionsOf(members: readonly Member[]) {
		return admissionsAndContractsOf(
			{ store, coordinator, wakesSandboxes },
			members,
		);
	}

	imageRoutes(app, { store, rooms, readSeated, objectStore, dataDir });

	mount(
		app,
		webApi.deliveries,
		sessions.required(async (c, user) => {
			const deliveries = await timeSpan(
				c.req.raw,
				"db",
				() => store.deliveriesForUser(user.id),
				(rows) => `n=${rows.length}`,
			);
			return c.json({ deliveries } satisfies z.infer<typeof DeliveryList>);
		}),
	);

	mount(
		app,
		webApi.createDelivery,
		withBody(
			sessions.required,
			CreateDeliveryRequest,
			async (c, body, user) => {
				const home = (await store.orgsOf(user.id)).find((org) =>
					may("createOrgDelivery", callers.of(user, org)),
				);
				if (home === undefined) return refuse(c, { kind: "no_org" });
				const created = await rooms.create(user, body, { id: home.id });
				return answerCreated(c, created);
			},
		),
	);

	historyRoutes(app, {
		store,
		readSeated,
		sessions,
		eventStream,
		heartbeatMs,
		closing,
	});

	mount(
		app,
		webApi.addAgent,
		withBody(
			seated,
			AddAgentRequest,
			async (c, body, { user, room, member }) => {
				const caller = await callers.in(user, room.delivery.orgId);
				const mayRunServerAgents = may("runServerAgents", caller);
				const mayRunSandboxAgents = may("runSandboxAgents", caller);
				const placed = await room.transaction(async () => {
					const machineState =
						body.host.kind === "machine"
							? await store.machineState(body.host.machineId)
							: undefined;
					const machineAdmission =
						machineState === undefined
							? undefined
							: await coordinator.machineAdmission(
									machineState.id,
									machineState.name,
									body.runner,
								);
					const decision = addAgent(
						room.state(),
						{
							member,
							mayRunServerAgents,
							mayRunSandboxAgents,
							wakesSandboxes,
						},
						body,
						(id) => (machineState?.id === id ? machineState : undefined),
						(id, runner) =>
							machineState?.id === id && machineAdmission !== undefined
								? machineAdmission
								: admissionOf(
										"这台机器",
										runner,
										"revoked",
										offlinePrograms()[runner],
										false,
									),
						(id) => (machineState?.id === id ? machineState.mounts : []),
					);
					if (!decision.ok) return decision;
					const joinedEvent = decision.events.find(
						(event) => event.kind === "member.joined",
					);
					const joinedHost =
						joinedEvent?.kind === "member.joined" &&
						joinedEvent.member.kind === "agent"
							? joinedEvent.member.agent.host
							: undefined;
					if (joinedHost?.kind === "machine" && "sandbox" in joinedHost) {
						await sandboxes?.register({
							id: joinedHost.machineId,
							ownerId: user.id,
							name: joinedHost.machineName,
							createdAt: new Date().toISOString(),
							sandbox: true,
						});
					}
					await room.append(decision.events);
					if (
						joinedEvent?.kind === "member.joined" &&
						joinedEvent.member.kind === "agent" &&
						joinedEvent.member.agent.workspace !== undefined
					) {
						const ws = joinedEvent.member.agent.workspace;
						const host = joinedEvent.member.agent.host;
						const nowIso = new Date().toISOString();
						await store.insertWorkspace({
							id: ws.id,
							deliveryId: room.delivery.id,
							memberId: joinedEvent.member.id,
							hostKind: host.kind,
							machineId: host.kind === "machine" ? host.machineId : null,
							backing: ws.backing,
							syncMode: ws.syncMode,
							createdAt: nowIso,
							updatedAt: nowIso,
						});
					}
					if (body.host.kind === "server") {
						await store.closeInvitesNotAllowedBy(
							room.delivery.id,
							policy.runServerAgents,
							new Date().toISOString(),
						);
					}
					return decision;
				});
				if (!placed.ok) return refuse(c, placed.rejection);
				if (body.host.kind === "sandbox") sandboxes?.kick();
				return c.json(
					{ memberId: placed.id } satisfies z.infer<typeof AddAgentResponse>,
					201,
				);
			},
		),
	);

	mount(
		app,
		webApi.agentReadiness,
		readSeated(async (c, { delivery }) => {
			const members = await store.roomMembers(delivery.id);
			const { admissions } = await admissionsOf(members);
			return c.json(readinessOf(admissions) satisfies AgentReadinessList);
		}),
	);

	messageRoutes(app, {
		store,
		seated,
		coordinator,
		objectStore,
		dataDir,
		admissionsOf,
	});

	mount(
		app,
		webApi.patchContext,
		withBody(
			seated,
			PatchContextRequest,
			async (c, { patches, base }, { room, member }) => {
				const written = await room.transaction(async () => {
					const decision = patchContext(room.state(), member, patches, base);
					if (!decision.ok) return decision;
					if (decision.events.length > 0) await room.append(decision.events);
					return { ok: true as const, seq: room.state().lastSeq };
				});
				if (!written.ok) {
					return written.reason === "stale"
						? fail(
								c,
								409,
								"stale_context",
								"The agreement changed before this edit was saved. Read the agreement again and send the patch with that base.",
							)
						: fail(
								c,
								400,
								"invalid_request",
								"That agreement patch does not apply. Send a non-empty patch, and include the current value of each field you change as base.",
							);
				}
				c.header(contextSequenceHeader, String(written.seq));
				return c.body(null, 204);
			},
		),
	);

	mount(
		app,
		webApi.decideCheck,
		withBody(
			seated,
			DecideCheckRequest,
			async (c, { agreed, authorizesRun }, ctx) => {
				const checkId = CheckId.safeParse(c.req.param("checkId"));
				if (!checkId.success) return notFound(c);
				const decision = await ctx.room.transaction(async () => {
					const made = decideCheck(
						ctx.room.state(),
						ctx.member,
						checkId.data,
						agreed,
						authorizesRun === true,
					);
					if (made.ok && made.events.length > 0) {
						await ctx.room.append(made.events);
					}
					return made;
				});
				if (decision.ok) return c.body(null, 204);
				return decision.reason === "not_found"
					? notFound(c)
					: fail(
							c,
							403,
							"forbidden",
							"Only a person in this room decides a check. An agent proposes one.",
						);
			},
		),
	);

	mount(
		app,
		webApi.cancelRun,
		seated(async (c, { room }) => {
			const runId = RunId.safeParse(c.req.param("runId"));
			if (!runId.success) return notFound(c);
			if (room.state().runs.has(runId.data)) {
				await coordinator.cancelRun(room.delivery.id, runId.data);
			}
			return c.body(null, 202);
		}),
	);

	mount(
		app,
		webApi.retryRun,
		seated(async (c, { room }) => {
			const runId = RunId.safeParse(c.req.param("runId"));
			if (!runId.success) return notFound(c);
			const run = room.state().runs.get(runId.data);
			if (
				run?.status.kind !== "finished" ||
				run.status.outcome.kind !== "failed"
			) {
				return notFound(c);
			}
			const agent = room
				.state()
				.members.find((member) => member.id === run.agentId);
			if (agent?.kind !== "agent" || agent.agent.host.kind !== "machine") {
				return notFound(c);
			}
			const machine = await store.machine(agent.agent.host.machineId);
			const { admissions } = await admissionsOf(room.state().members);
			const admission = admissions.get(run.agentId);
			if (
				machine === undefined ||
				run.status.outcome.failure.reason === "machine-revoked" ||
				admission?.kind === "revoked"
			) {
				return fail(
					c,
					409,
					"program_not_ready",
					`「${agent.agent.host.machineName}」的凭证已经撤销。重新连接会换成一台新机器，原来的 Agent 还绑在旧机器上，不能在这里重新发起。`,
				);
			}
			if (admission !== undefined && blocksMention(admission)) {
				return fail(c, 409, "program_not_ready", admission.hint);
			}
			const written = await room.append((state) => {
				if (followUpRun([...state.runs.values()], run) !== undefined) return [];
				const yes = yesForRetry(state, run);
				return [
					{
						kind: "run.queued" as const,
						run: {
							id: newId.run(),
							agentId: run.agentId,
							triggerMessageId: run.triggerMessageId,
							...(!offersThinking(agent.agent.runner) ||
							run.thinking === undefined
								? {}
								: { thinking: run.thinking }),
							...(run.sync === undefined ? {} : { sync: run.sync }),
							...(yes === undefined ? {} : { continues: yes.id }),
						},
					},
				];
			});
			if (written.some((event) => event.kind === "run.queued")) {
				await coordinator.waitForQueuedRuns();
			}
			return c.body(null, 202);
		}),
	);
};
