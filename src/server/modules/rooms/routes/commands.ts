import type { Hono } from "hono";
import { OwnerCommandId } from "../../../../../packages/contract/src/ids.ts";
import {
	DecideCommandRequest,
	webApi,
} from "../../../../../packages/contract/src/web-api.ts";
import type { Logger } from "../../../../runtime/log.ts";
import { fail, mount, notFound, withBody } from "../../../http.ts";
import type { Sessions } from "../../accounts/index.ts";
import type { DurableRunCoordinator } from "../../runs/index.ts";
import { continuingRun, decideCommand } from "../owner-commands.ts";
import type { Rooms } from "../rooms.ts";
import type { RoomsStore } from "../store.ts";
import { seatedIn } from "./deliveries.ts";

export function commandRoutes(
	app: Hono,
	{
		store,
		rooms,
		sessions,
		coordinator,
		log,
	}: {
		store: RoomsStore;
		rooms: Rooms;
		sessions: Sessions;
		coordinator: DurableRunCoordinator;
		log: Logger;
	},
): void {
	mount(
		app,
		webApi.decideCommand,
		withBody(
			seatedIn({ rooms, sessions }),
			DecideCommandRequest,
			async (c, { allowed }, { room, member }) => {
				const parsed = OwnerCommandId.safeParse(c.req.param("commandId"));
				if (!parsed.success) return notFound(c);
				const commandId = parsed.data;
				const decision = await room.transaction(async () => {
					const { commands, members } = room.state();
					const agent = members.find(
						({ id }) => id === commands.get(commandId)?.agentId,
					);
					const machine =
						agent?.kind === "agent" && agent.agent.host.kind === "machine"
							? await store.machine(agent.agent.host.machineId)
							: undefined;
					const made = decideCommand(
						room.state(),
						member,
						commandId,
						allowed,
						machine?.ownerId,
					);
					if (!made.ok) return made;
					await room.append(made.events);
					if (!allowed || made.events.length === 0 || machine === undefined) {
						return { ...made, started: false };
					}
					const queued = (await coordinator.isMachineOnline(machine.id))
						? await room.append((state) => continuingRun(state, commandId))
						: [];
					if (queued.length === 0) {
						await store.oweCommandRun({
							commandId,
							deliveryId: room.delivery.id,
							machineId: machine.id,
							createdAt: new Date().toISOString(),
						});
					}
					return { ...made, started: queued.length > 0 };
				});
				if (decision.ok) {
					if (decision.events.length > 0) {
						log.info("command.decided", {
							deliveryId: room.delivery.id,
							commandId,
							allowed,
						});
					}
					if (decision.started) {
						await coordinator.drainOutboxOnce();
						coordinator.kickOutbox();
					}
					return c.body(null, 204);
				}
				switch (decision.reason) {
					case "not_found":
						return notFound(c);
					case "forbidden":
						return fail(
							c,
							403,
							"forbidden",
							"只有这台电脑的主人能决定要不要运行这条命令。",
						);
					case "closed":
						return fail(
							c,
							409,
							"invalid_request",
							"这条命令已经有了答复，或者已经撤回，不能再决定。",
						);
					case "revoked":
						return fail(
							c,
							409,
							"program_not_ready",
							"这台电脑的凭证已经撤销，不能再运行这条命令。",
						);
					default: {
						const _exhaustive: never = decision.reason;
						return _exhaustive;
					}
				}
			},
		),
	);
}
