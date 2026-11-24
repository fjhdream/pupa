import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Context, Hono } from "hono";
import { z } from "zod";
import {
	AddAgentRequest,
	type AddAgentResponse,
	CreateDeliveryRequest,
	type CreatedInvite,
	CreateInviteRequest,
	type DeliveryList,
	PostMessageRequest,
	type PostMessageResponse,
	paths,
	type User,
} from "../../shared/api.ts";
import type { HumanMember, TimelineEvent } from "../../shared/events.ts";
import { DeliveryId, newId, RunId } from "../../shared/ids.ts";
import { humanOf } from "../../shared/room.ts";
import type { Services } from "../app.ts";
import { hashToken, newToken } from "../auth.ts";
import {
	addAgent,
	admit,
	deliveryAsSeenBy,
	foundDelivery,
	inviteTo,
	postMessage,
} from "../decisions.ts";
import {
	createStreamSlots,
	fail,
	notFound,
	parseBody,
	refuse,
	streamFrames,
} from "../http.ts";
import { openRoom, type Room } from "../room.ts";
import type { SessionKey } from "../sessions.ts";
import type { DeliveryRecord } from "../store.ts";

const Cursor = z.coerce.number().int().nonnegative().default(0);
const inviteLifetimeMs = 7 * 24 * 60 * 60 * 1000;
const maxStreamsPerSession = 16;
const maxStreamsPerAccount = 64;
const maxStreams = 2000;

type Seat = {
	user: User;
	room: Room;
	member: HumanMember;
	session: SessionKey;
};

export const deliveryRoutes = (
	app: Hono,
	{
		dataDir,
		store,
		rooms,
		sessions,
		scheduler,
		heartbeatMs,
		log,
		closing,
	}: Services,
) => {
	const streamSlots = createStreamSlots({
		total: maxStreams,
		each: { session: maxStreamsPerSession, account: maxStreamsPerAccount },
	});

	const roomOf = (id: string | undefined) => {
		const parsed = DeliveryId.safeParse(id);
		return parsed.success ? rooms.get(parsed.data) : undefined;
	};

	const seated = (
		handler: (c: Context, seat: Seat) => Response | Promise<Response>,
	) =>
		sessions.required((c, user, session) => {
			const room = roomOf(c.req.param("id"));
			if (room === undefined) return notFound(c);
			const admitted = admit(room.state(), user);
			return admitted.ok
				? handler(c, { user, room, member: admitted.member, session })
				: refuse(c, admitted.rejection);
		});

	const workspaceFor = (id: DeliveryId, requested: string | null) => {
		if (requested === null) {
			const dir = join(dataDir, "workspaces", id);
			mkdirSync(dir, { recursive: true });
			const started = spawnSync("git", ["init", "--quiet"], { cwd: dir });
			if (started.status !== 0) {
				log.info("workspace.not_a_repository", { deliveryId: id });
			}
			return dir;
		}
		if (!isAbsolute(requested)) return undefined;
		try {
			const real = realpathSync.native(requested);
			return statSync(real).isDirectory() ? real : undefined;
		} catch {
			return undefined;
		}
	};

	app.get(
		paths.deliveries,
		sessions.required((c, user) =>
			c.json({
				deliveries: store
					.deliveries()
					.filter((delivery) => {
						const room = rooms.get(delivery.id);
						return room !== undefined && humanOf(room.state(), user.id);
					})
					.map((delivery) => deliveryAsSeenBy(user, delivery)),
			} satisfies z.infer<typeof DeliveryList>),
		),
	);

	app.post(
		paths.deliveries,
		sessions.required(async (c, user) => {
			const body = await parseBody(c, CreateDeliveryRequest);
			if (!body.ok) return body.response;
			const decision = foundDelivery(user, body.value);
			if (!decision.ok) return refuse(c, decision.rejection);
			const id = newId.delivery();
			const workspaceDir = workspaceFor(id, body.value.workspaceDir);
			if (workspaceDir === undefined) {
				return fail(
					c,
					400,
					"workspace_not_a_directory",
					"workspaceDir must be an absolute path to an existing directory.",
				);
			}
			const delivery: DeliveryRecord = {
				id,
				title: body.value.title,
				brief: body.value.brief,
				workspaceDir,
				ownerId: decision.id,
				createdAt: new Date().toISOString(),
			};
			const room = store.transaction(() => {
				store.insertDelivery(delivery);
				const room = openRoom(store, delivery);
				room.append(decision.events);
				return room;
			});
			rooms.set(id, room);
			log.info("delivery.created", {
				deliveryId: id,
				userId: user.id,
				workspaceDir,
			});
			return c.json(deliveryAsSeenBy(user, delivery), 201);
		}),
	);

	app.get(
		"/api/deliveries/:id/events",
		seated((c, { user, room, session }) => {
			const after = Cursor.safeParse(c.req.query("after"));
			const lastEventId = Cursor.safeParse(c.req.header("last-event-id"));
			if (!after.success || !lastEventId.success) {
				return fail(
					c,
					400,
					"invalid_request",
					"after and Last-Event-ID must be non-negative integers.",
				);
			}
			const cursor = Math.max(after.data, lastEventId.data);
			const frame = (event: TimelineEvent) => ({
				id: String(event.seq),
				data: JSON.stringify(event),
			});
			const stillSeated = () => {
				const user = sessions.userBy(session);
				return user !== undefined && admit(room.state(), user).ok;
			};
			const release = streamSlots.take({ session, account: user.id });
			if (release === undefined) {
				return fail(
					c,
					429,
					"too_many_attempts",
					"Too many event streams are open. Close other tabs of Pupa, or try again in a moment.",
				);
			}
			return streamFrames(
				c,
				{ closing, heartbeatMs, alive: stillSeated, release },
				({ push, abort }) => {
					const unwatch = sessions.watch(session, abort);
					const unsubscribe = room.subscribe((event) => push(frame(event)));
					return {
						replay: room.eventsAfter(cursor).map(frame),
						detach: () => {
							unwatch();
							unsubscribe();
						},
					};
				},
			);
		}),
	);

	app.post(
		"/api/deliveries/:id/agents",
		seated(async (c, { user, room, member }) => {
			const body = await parseBody(c, AddAgentRequest);
			if (!body.ok) return body.response;
			const decision = addAgent(
				room.state(),
				{ member, isAdmin: user.isAdmin },
				body.value,
				(id) => store.machine(id),
			);
			if (!decision.ok) return refuse(c, decision.rejection);
			store.transaction(() => {
				room.append(decision.events);
				if (body.value.host.kind === "server") {
					store.closeInvitesFromNonAdmins(
						room.delivery.id,
						new Date().toISOString(),
					);
				}
			});
			return c.json(
				{ memberId: decision.id } satisfies z.infer<typeof AddAgentResponse>,
				201,
			);
		}),
	);

	app.post(
		"/api/deliveries/:id/messages",
		seated(async (c, { room, member }) => {
			const body = await parseBody(c, PostMessageRequest);
			if (!body.ok) return body.response;
			const decision = postMessage(room.state(), member, body.value.body);
			for (const event of room.append(decision.events)) {
				if (event.kind === "run.queued") scheduler.enqueue(room, event.run);
			}
			return c.json(
				{ messageId: decision.id } satisfies z.infer<
					typeof PostMessageResponse
				>,
				201,
			);
		}),
	);

	app.post(
		"/api/deliveries/:id/invites",
		seated(async (c, { user, room, member }) => {
			const body = await parseBody(c, CreateInviteRequest);
			if (!body.ok) return body.response;
			const { email } = body.value;
			const decision = inviteTo(
				room.state(),
				{ member, isAdmin: user.isAdmin },
				{ email, userId: store.accountByEmail(email)?.user.id },
			);
			if (!decision.ok) return refuse(c, decision.rejection);
			const token = newToken.invite();
			const now = new Date();
			const expiresAt = new Date(
				now.getTime() + inviteLifetimeMs,
			).toISOString();
			store.insertInvite({
				tokenHash: hashToken(token),
				deliveryId: room.delivery.id,
				email,
				createdBy: user.id,
				createdAt: now.toISOString(),
				expiresAt,
			});
			log.info("invite.created", {
				deliveryId: room.delivery.id,
				userId: user.id,
			});
			return c.json({ token, email, expiresAt } satisfies CreatedInvite, 201);
		}),
	);

	app.post(
		"/api/deliveries/:id/runs/:runId/cancel",
		seated((c, { room }) => {
			const runId = RunId.safeParse(c.req.param("runId"));
			if (!runId.success) return notFound(c);
			if (room.state().runs.has(runId.data)) scheduler.cancel(runId.data);
			return c.body(null, 202);
		}),
	);
};
