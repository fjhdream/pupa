import type { Context, Hono } from "hono";
import type { z } from "zod";
import {
	ImageId,
	MachineId,
	newId,
	RunId,
} from "../../../../../packages/contract/src/ids.ts";
import {
	MachineHeartbeatRequest,
	type MachineHeldClaim,
	MachineHeldReport,
	MachineProgramsReport,
	MachinePullRequest,
	MachineResultRequest,
	MachineStepsRequest,
	MachineToken,
	machineApi,
	machineConnectionHeader,
} from "../../../../../packages/contract/src/machine-api.ts";
import {
	offlinePrograms,
	programsFromReport,
} from "../../../../../packages/contract/src/programs.ts";
import {
	contractHeader,
	versionOf,
} from "../../../../../packages/contract/src/version.ts";
import {
	type CreatedMachine,
	CreateMachineRequest,
	type DesktopReconnect,
	type Machine,
	type MachineList,
	webApi,
} from "../../../../../packages/contract/src/web-api.ts";
import type { Logger } from "../../../../runtime/log.ts";
import {
	fenced,
	mount,
	notFound,
	parseBody,
	streamFrames,
	unauthenticated,
	withBody,
} from "../../../http.ts";
import type { LocalComputer } from "../../../local-computer.ts";
import type { MachineRecord, MachineStateRecord } from "../../../store.ts";
import type { Sessions } from "../../accounts/index.ts";
import { hashToken, newToken } from "../../accounts/index.ts";
import type { ObjectStore } from "../../images/index.ts";
import { imageResponseHeaders, readImage } from "../../images/index.ts";
import type { DurableRunCoordinator } from "../durable-runs.ts";
import type { RunsStore } from "../store.ts";

const bearer = /^Bearer\s+(\S+)$/i;

const viewStateIn =
	(coordinator: DurableRunCoordinator) =>
	(machine: MachineStateRecord): Machine => {
		const status = coordinator.machineView(machine);
		return {
			id: machine.id,
			name: machine.name,
			online: status.online,
			programs: status.programs,
			mounts: [...machine.mounts],
			createdAt: machine.createdAt,
		};
	};

export const addMachineRoutes = (
	app: Hono,
	{
		store,
		sessions,
		log,
	}: {
		store: RunsStore;
		sessions: Sessions;
		log: Logger;
	},
) => {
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
					{
						machine: {
							id: machine.id,
							name: machine.name,
							online: false,
							programs: offlinePrograms(),
							mounts: [],
							createdAt: machine.createdAt,
						},
						token,
					} satisfies CreatedMachine,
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
		sessions,
		coordinator,
		objectStore,
		localComputer,
		heartbeatMs,
		log,
		closing,
		dataDir,
	}: {
		store: RunsStore;
		sessions: Sessions;
		coordinator: DurableRunCoordinator;
		objectStore: ObjectStore;
		localComputer: LocalComputer | undefined;
		heartbeatMs: number;
		log: Logger;
		closing: AbortSignal;
		dataDir: string;
	},
) => {
	const view = viewStateIn(coordinator);
	const logPrograms = (
		machineId: MachineId,
		reported: z.infer<typeof MachineProgramsReport>["programs"],
		contract: string | undefined,
	) => {
		const p = programsFromReport(reported, contract);
		log.info("machine.programs", {
			machineId,
			claudeCode: p["claude-code"].state === "ready",
			codex: p.codex.state === "ready",
			cursor: p.cursor.state === "ready",
			antigravity: p.antigravity.state === "ready",
		});
	};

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
				machines: (await store.machineStatesOf(user.id)).map(view),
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
			await coordinator.revokeMachine(id.data);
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
			await store.requestMachineReconnect(machine.id);
			return c.body(null, 204);
		}),
	);

	mount(
		app,
		machineApi.hurry,
		authenticated(async (c, machine) =>
			c.json({ hurry: await store.takeMachineReconnect(machine.id) }),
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
		machineApi.heartbeat,
		authenticated(async (c, machine) => {
			const body = await parseBody(c, MachineHeartbeatRequest);
			if (!body.ok) return body.response;
			const contract =
				body.value.contractVersion ?? c.req.header(contractHeader);
			const response = await coordinator.heartbeatMachine(machine.id, {
				...body.value,
				contractVersion: contract,
			});
			if (response === undefined) return unauthenticated(c);
			if (response.sessionExpired === true) {
				return fenced(c, 409, "session_expired");
			}
			if (body.value.register === true && !response.replaced) {
				log.info("machine.connected", { machineId: machine.id });
			}
			if (body.value.programs !== undefined && !response.replaced) {
				logPrograms(machine.id, body.value.programs, contract);
			}
			return c.json(response);
		}),
	);

	mount(
		app,
		machineApi.pull,
		authenticated(async (c, machine) => {
			const body = await parseBody(c, MachinePullRequest);
			if (!body.ok) return body.response;
			const response = await coordinator.pullMachineJobs(
				machine.id,
				machine.name,
				body.value,
				{ signal: c.req.raw.signal, serverClosing: closing },
			);
			if (response === undefined) return unauthenticated(c);
			return c.json(response);
		}),
	);

	mount(
		app,
		machineApi.jobs,
		authenticated(async (c, machine, tokenHash) => {
			log.info("machine.connected", { machineId: machine.id });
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
						await coordinator.touchLegacyStream(current.id, connectionId);
						return true;
					},
				},
				async ({ push, end, abort }) => {
					const disconnect = await coordinator.connectLegacyStream(
						machine.id,
						machine.name,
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
						detach: async () => {
							await disconnect();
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
			const accepted = await coordinator.claimLegacyHeld(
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
				!(await coordinator.reportLegacyPrograms(
					machine.id,
					body.value.connectionId,
					body.value.programs,
				))
			) {
				return notFound(c);
			}
			logPrograms(
				machine.id,
				body.value.programs,
				c.req.header(contractHeader),
			);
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
			return (await coordinator.recordMachineSteps(
				machine.id,
				runId.data,
				body.value,
				versionOf(c.req.header(contractHeader)),
			))
				? c.body(null, 204)
				: fenced(c, 404, "steps_fenced");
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
			return (await coordinator.finishMachineRun(
				machine.id,
				runId.data,
				body.value,
				versionOf(c.req.header(contractHeader)),
			))
				? c.body(null, 204)
				: fenced(c, 404, "result_fenced");
		}),
	);

	mount(
		app,
		machineApi.jobImage,
		authenticated(async (c, machine) => {
			const runId = RunId.safeParse(c.req.param("runId"));
			const imageId = ImageId.safeParse(c.req.param("imageId"));
			if (!runId.success || !imageId.success) return notFound(c);
			const access = await store.jobImageAccess(
				runId.data,
				imageId.data,
				machine.id,
			);
			if (access === undefined) return notFound(c);
			if (access.objectKey !== undefined) {
				let bytes = await objectStore.readObject(access.objectKey, {
					deliveryId: access.deliveryId,
					imageId: imageId.data,
				});
				if (bytes === undefined && access.image.sha256 !== undefined) {
					const canonicalKey = objectStore.assetBlobKey(
						access.deliveryId,
						access.image.sha256,
					);
					if (canonicalKey !== access.objectKey) {
						bytes = await objectStore.readObject(canonicalKey, {
							deliveryId: access.deliveryId,
							imageId: imageId.data,
						});
					}
				}
				if (bytes === undefined) return notFound(c);
				return new Response(Uint8Array.from(bytes), {
					status: 200,
					headers: imageResponseHeaders(access.image),
				});
			}
			const legacy = readImage(dataDir, access.deliveryId, imageId.data);
			if (legacy === undefined) return notFound(c);
			return new Response(Uint8Array.from(legacy.bytes), {
				status: 200,
				headers: imageResponseHeaders(legacy.image),
			});
		}),
	);
};
