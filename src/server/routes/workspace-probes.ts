import { setTimeout as sleep } from "node:timers/promises";
import type { Context, Hono } from "hono";
import { WorkspaceProbeId } from "../../../packages/contract/src/ids.ts";
import {
	MachineToken,
	machineApi,
	WorkspaceProbeReport,
	WorkspaceProbeWait,
	type WorkspaceProbeWaitReply,
} from "../../../packages/contract/src/machine-api.ts";
import { acceptReportedDirectory } from "../../runtime/workspace-path.ts";
import { hashToken } from "../auth.ts";
import { mount, notFound, parseBody, unauthenticated } from "../http.ts";
import type { MachineRecord, Store } from "../store.ts";

const bearer = /^Bearer\s+(\S+)$/i;
const longestWaitMs = 4_000;

export const workspaceProbeRoutes = (
	app: Hono,
	{
		store,
		closing,
	}: {
		store: Store;
		closing: AbortSignal;
	},
) => {
	const authenticated =
		(
			handler: (
				c: Context,
				machine: MachineRecord,
			) => Response | Promise<Response>,
		) =>
		async (c: Context) => {
			const token = MachineToken.safeParse(
				c.req.header("authorization")?.match(bearer)?.[1],
			);
			const machine = token.success
				? await store.machineByToken(hashToken(token.data))
				: undefined;
			return machine === undefined ? unauthenticated(c) : handler(c, machine);
		};

	mount(
		app,
		machineApi.workspaceProbes,
		authenticated(async (c, machine) => {
			const body = await parseBody(c, WorkspaceProbeWait);
			if (!body.ok) return body.response;
			const deadline = Date.now() + Math.min(body.value.waitMs, longestWaitMs);
			const stop = AbortSignal.any([c.req.raw.signal, closing]);
			while (Date.now() < deadline && !stop.aborted) {
				const next = await store.nextWorkspaceProbe(
					machine.ownerId,
					machine.id,
				);
				if (next !== undefined) {
					return c.json({
						probe: { id: next.id, path: next.requested },
					} satisfies WorkspaceProbeWaitReply);
				}
				await sleep(50, undefined, { signal: stop }).catch(() => {});
			}
			return c.json({ probe: null } satisfies WorkspaceProbeWaitReply);
		}),
	);

	mount(
		app,
		machineApi.workspaceProbeReport,
		authenticated(async (c, machine) => {
			const id = WorkspaceProbeId.safeParse(c.req.param("id"));
			if (!id.success) return notFound(c);
			const probe = await store.workspaceProbe(id.data);
			if (probe === undefined || probe.ownerId !== machine.ownerId) {
				return notFound(c);
			}
			const body = await parseBody(c, WorkspaceProbeReport);
			if (!body.ok) return body.response;
			const accepted =
				body.value.path === null
					? undefined
					: acceptReportedDirectory(body.value.path);
			await store.answerWorkspaceProbe({
				probeId: id.data,
				machineId: machine.id,
				realPath: accepted ?? null,
			});
			return c.body(null, 204);
		}),
	);
};
