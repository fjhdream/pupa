import type { Hono } from "hono";
import type { z } from "zod";
import {
	ImageId,
	MachineId,
	newId,
	RunId,
} from "../../../../../packages/contract/src/ids.ts";
import {
	type MachineCommandAnswer,
	MachineCommandRequest,
	MachineHeartbeatRequest,
	type MachineProgramsReport,
	MachinePullRequest,
	MachineResultRequest,
	type MachineSelf,
	MachineStepsRequest,
	machineApi,
} from "../../../../../packages/contract/src/machine-api.ts";
import {
	offlinePrograms,
	programsFromReport,
} from "../../../../../packages/contract/src/programs.ts";
import { contractHeader } from "../../../../../packages/contract/src/version.ts";
import {
	type CreatedMachine,
	CreateMachineRequest,
	type Machine,
	MachineAutoApproveRequest,
	type MachineList,
	webApi,
} from "../../../../../packages/contract/src/web-api.ts";
import type { Logger } from "../../../../runtime/log.ts";
import {
	fenced,
	mount,
	notFound,
	parseBody,
	unauthenticated,
	withBody,
} from "../../../http.ts";
import { createMachineAuthenticator } from "../../../machine-auth.ts";
import type { MachineRecord, MachineStateRecord } from "../../../store.ts";
import type { Sessions } from "../../accounts/index.ts";
import { hashToken, newToken } from "../../accounts/index.ts";
import type { ObjectStore } from "../../images/index.ts";
import { imageResponseHeaders, readImage } from "../../images/index.ts";
import type { DurableRunCoordinator } from "../durable-runs.ts";
import type { RunsStore } from "../store.ts";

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
			autoApprove: machine.autoApprove === true,
		};
	};

export const machineRoutes = (
	app: Hono,
	{
		store,
		sessions,
		coordinator,
		objectStore,
		log,
		closing,
		dataDir,
	}: {
		store: RunsStore;
		sessions: Sessions;
		coordinator: DurableRunCoordinator;
		objectStore: ObjectStore;
		log: Logger;
		closing: AbortSignal;
		dataDir: string;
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
							autoApprove: false,
						},
						token,
					} satisfies CreatedMachine,
					201,
				);
			},
		),
	);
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

	const authenticated = createMachineAuthenticator(store);

	mount(
		app,
		machineApi.self,
		authenticated((c, machine) =>
			c.json({
				machineId: machine.id,
				name: machine.name,
				ownerId: machine.ownerId,
			} satisfies MachineSelf),
		),
	);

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
		webApi.setMachineAutoApprove,
		withBody(
			sessions.required,
			MachineAutoApproveRequest,
			async (c, { enabled }, user) => {
				const id = MachineId.safeParse(c.req.param("id"));
				if (
					!id.success ||
					!(await store.setMachineAutoApprove(id.data, user.id, enabled))
				) {
					return notFound(c);
				}
				log.info("machine.auto_approve", {
					machineId: id.data,
					userId: user.id,
					enabled,
				});
				return c.body(null, 204);
			},
		),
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
			))
				? c.body(null, 204)
				: fenced(c, 404, "result_fenced");
		}),
	);

	mount(
		app,
		machineApi.command,
		authenticated(async (c, machine) => {
			const runId = RunId.safeParse(c.req.param("runId"));
			if (!runId.success) return notFound(c);
			const body = await parseBody(c, MachineCommandRequest);
			if (!body.ok) return body.response;
			const answer = await coordinator.askOwner(
				machine,
				runId.data,
				body.value,
			);
			return answer === undefined
				? fenced(c, 404, "command_fenced")
				: c.json({ answer } satisfies MachineCommandAnswer);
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
				if (bytes === undefined && access.sha256 !== undefined) {
					const canonicalKey = objectStore.assetBlobKey(
						access.deliveryId,
						access.sha256,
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
