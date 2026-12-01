import type { Context, Hono } from "hono";
import type { z } from "zod";
import {
	ImageId,
	MachineId,
	newId,
	RunId,
} from "../../../packages/contract/src/ids.ts";
import { imagesOf } from "../../../packages/contract/src/images.ts";
import {
	type MachineHeldClaim,
	MachineHeldReport,
	MachineProgramsReport,
	MachineResultRequest,
	MachineStepsRequest,
	MachineToken,
	machineApi,
	machineConnectionHeader,
} from "../../../packages/contract/src/machine-api.ts";
import {
	contractHeader,
	versionOf,
} from "../../../packages/contract/src/version.ts";
import {
	type CreatedMachine,
	CreateMachineRequest,
	type DesktopReconnect,
	type Machine,
	type MachineList,
	webApi,
} from "../../../packages/contract/src/web-api.ts";
import type { Logger } from "../../runtime/log.ts";
import { hashToken, newToken } from "../auth.ts";
import {
	mount,
	notFound,
	parseBody,
	streamFrames,
	unauthenticated,
	withBody,
} from "../http.ts";
import { imageResponseHeaders, readImage } from "../images.ts";
import type { LocalComputer } from "../local-computer.ts";
import type { MachineHub } from "../machines.ts";
import type { Rooms } from "../rooms.ts";
import type { Sessions } from "../sessions.ts";
import type { MachineRecord, Store } from "../store.ts";

const bearer = /^Bearer\s+(\S+)$/i;

const viewIn =
	(machines: MachineHub) =>
	(machine: MachineRecord): Machine => {
		const status = machines.status(machine.id);
		return {
			id: machine.id,
			name: machine.name,
			online: status.online,
			programs: status.programs,
			createdAt: machine.createdAt,
		};
	};

// Adding a machine hands out a token for another computer, so only a shared
// server offers it.
export const addMachineRoutes = (
	app: Hono,
	{
		store,
		sessions,
		machines,
		log,
	}: {
		store: Store;
		sessions: Sessions;
		machines: MachineHub;
		log: Logger;
	},
) => {
	const view = viewIn(machines);
	mount(
		app,
		webApi.createMachine,
		withBody(
			sessions.required,
			CreateMachineRequest,
			async (c, { name }, user) => {
				const token = newToken.machine();
				const machine: MachineRecord = {
					id: newId.machine(),
					ownerId: user.id,
					name,
					createdAt: new Date().toISOString(),
				};
				await store.insertMachine(machine, hashToken(token));
				log.info("machine.created", { machineId: machine.id, userId: user.id });
				return c.json(
					{ machine: view(machine), token } satisfies CreatedMachine,
					201,
				);
			},
		),
	);
};

export const machineRoutes = (
	app: Hono,
	{
		store,
		rooms,
		sessions,
		machines,
		localComputer,
		heartbeatMs,
		log,
		closing,
		dataDir,
	}: {
		store: Store;
		rooms: Rooms;
		sessions: Sessions;
		machines: MachineHub;
		localComputer: LocalComputer | undefined;
		heartbeatMs: number;
		log: Logger;
		closing: AbortSignal;
		dataDir: string;
	},
) => {
	const view = viewIn(machines);

	const authenticated =
		(
			handler: (
				c: Context,
				machine: MachineRecord,
				tokenHash: string,
			) => Response | Promise<Response>,
		) =>
		async (c: Context) => {
			const token = MachineToken.safeParse(
				c.req.header("authorization")?.match(bearer)?.[1],
			);
			const tokenHash = token.success ? hashToken(token.data) : undefined;
			const machine =
				tokenHash === undefined
					? undefined
					: await store.machineByToken(tokenHash);
			return tokenHash === undefined || machine === undefined
				? unauthenticated(c)
				: handler(c, machine, tokenHash);
		};

	mount(
		app,
		webApi.machines,
		sessions.required(async (c, user) =>
			c.json({
				machines: (await store.machinesOf(user.id)).map(view),
			} satisfies z.infer<typeof MachineList>),
		),
	);

	mount(
		app,
		webApi.revokeMachine,
		sessions.required(async (c, user) => {
			const id = MachineId.safeParse(c.req.param("id"));
			if (
				!id.success ||
				!(await store.revokeMachine(id.data, user.id, new Date().toISOString()))
			) {
				return notFound(c);
			}
			machines.drop(id.data);
			log.info("machine.revoked", { machineId: id.data, userId: user.id });
			return c.body(null, 204);
		}),
	);

	mount(
		app,
		webApi.reconnectMachine,
		sessions.required(async (c, user) => {
			const id = MachineId.safeParse(c.req.param("id"));
			if (!id.success) return notFound(c);
			const machine = await store.machine(id.data);
			if (machine === undefined || machine.ownerId !== user.id)
				return notFound(c);
			machines.requestReconnect(machine.id);
			return c.body(null, 204);
		}),
	);

	mount(
		app,
		machineApi.hurry,
		authenticated(async (c, machine) =>
			c.json({ hurry: machines.takeReconnect(machine.id) }),
		),
	);

	mount(
		app,
		webApi.desktopReconnect,
		sessions.required((c, user) =>
			c.json({
				needed: localComputer?.reconnectNeeded(user) ?? false,
			} satisfies DesktopReconnect),
		),
	);

	mount(
		app,
		webApi.reconnectDesktop,
		sessions.required((c, user) =>
			localComputer?.reconnect(user) ? c.body(null, 204) : notFound(c),
		),
	);

	mount(
		app,
		machineApi.jobs,
		authenticated(async (c, machine, tokenHash) => {
			log.info("machine.connected", { machineId: machine.id });
			machines.beat(machine.id);
			await store.touchMachine(machine.id, new Date().toISOString());
			const connectionId = newId.machineConnection();
			c.header(machineConnectionHeader, connectionId);
			return streamFrames(
				c,
				{
					closing,
					heartbeatMs,
					alive: async () => {
						const current = await store.machineByToken(tokenHash);
						if (current === undefined) return false;
						machines.beat(current.id);
						await store.touchMachine(current.id, new Date().toISOString());
						return true;
					},
				},
				({ push, end, abort }) => {
					const disconnect = machines.connect(
						machine.id,
						connectionId,
						{
							send: (event) => push({ data: JSON.stringify(event) }),
							close: end,
							abort,
						},
						versionOf(c.req.header(contractHeader)),
					);
					return {
						replay: [],
						detach: () => {
							disconnect();
							log.info("machine.disconnected", { machineId: machine.id });
						},
					};
				},
			);
		}),
	);

	mount(
		app,
		machineApi.held,
		authenticated(async (c, machine) => {
			const body = await parseBody(c, MachineHeldReport);
			if (!body.ok) return body.response;
			const accepted = machines.claim(
				machine.id,
				body.value.connectionId,
				body.value.runs,
			);
			if (accepted === undefined) return notFound(c);
			return c.json({ runIds: accepted } satisfies MachineHeldClaim);
		}),
	);

	mount(
		app,
		machineApi.programs,
		authenticated(async (c, machine) => {
			const body = await parseBody(c, MachineProgramsReport);
			if (!body.ok) return body.response;
			if (
				!machines.reportPrograms(
					machine.id,
					body.value.connectionId,
					body.value.programs,
				)
			) {
				return notFound(c);
			}
			const reported = body.value.programs;
			log.info("machine.programs", {
				machineId: machine.id,
				claudeCode:
					reported["claude-code"].installed && reported["claude-code"].loggedIn,
				codex: reported.codex.installed && reported.codex.loggedIn,
				cursor: reported.cursor.installed && reported.cursor.loggedIn,
				antigravity:
					reported.antigravity.installed && reported.antigravity.loggedIn,
			});
			return c.body(null, 204);
		}),
	);

	mount(
		app,
		machineApi.steps,
		authenticated(async (c, machine) => {
			const runId = RunId.safeParse(c.req.param("runId"));
			if (!runId.success) return notFound(c);
			const body = await parseBody(c, MachineStepsRequest);
			if (!body.ok) return body.response;
			return (await machines.steps(machine.id, runId.data, body.value))
				? c.body(null, 204)
				: notFound(c);
		}),
	);

	mount(
		app,
		machineApi.result,
		authenticated(async (c, machine) => {
			const runId = RunId.safeParse(c.req.param("runId"));
			if (!runId.success) return notFound(c);
			const body = await parseBody(c, MachineResultRequest);
			if (!body.ok) return body.response;
			return (await machines.finish(machine.id, runId.data, body.value))
				? c.body(null, 204)
				: notFound(c);
		}),
	);

	mount(
		app,
		machineApi.jobImage,
		authenticated(async (c, machine) => {
			const runId = RunId.safeParse(c.req.param("runId"));
			const imageId = ImageId.safeParse(c.req.param("imageId"));
			if (!runId.success || !imageId.success) return notFound(c);
			for (const delivery of await store.deliveries()) {
				const room = rooms.get(delivery.id);
				const run = room?.state().runs.get(runId.data);
				if (room === undefined || run === undefined) continue;
				const member = room
					.state()
					.members.find((candidate) => candidate.id === run.agentId);
				if (
					member?.kind !== "agent" ||
					member.agent.host.kind !== "machine" ||
					member.agent.host.machineId !== machine.id
				) {
					return notFound(c);
				}
				const trigger = room
					.state()
					.items.find(
						(item) =>
							item.kind === "message" &&
							item.message.id === run.triggerMessageId,
					);
				if (
					trigger?.kind !== "message" ||
					!imagesOf(trigger.message).some((image) => image.id === imageId.data)
				) {
					return notFound(c);
				}
				const stored = readImage(dataDir, delivery.id, imageId.data);
				if (stored === undefined) return notFound(c);
				return new Response(Uint8Array.from(stored.bytes), {
					status: 200,
					headers: imageResponseHeaders(stored.image),
				});
			}
			return notFound(c);
		}),
	);
};
