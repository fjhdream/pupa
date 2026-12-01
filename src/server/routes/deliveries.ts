import type { Hono } from "hono";
import { z } from "zod";
import type {
	HumanMember,
	Member,
	TimelineEvent,
} from "../../../packages/contract/src/events.ts";
import {
	DeliveryId,
	ImageId,
	type MachineId,
	type MemberId,
	type MessageId,
	newId,
	RunId,
} from "../../../packages/contract/src/ids.ts";
import {
	ImageMediaType,
	imageLimits,
	imageNameFromHeader,
	imageNameHeader,
	imageSentences,
	MessageImage,
} from "../../../packages/contract/src/images.ts";
import {
	type Admission,
	admissionOf,
	blocksMention,
	type MachinePresence,
} from "../../../packages/contract/src/programs.ts";
import { humanOf } from "../../../packages/contract/src/room.ts";
import { offersThinking } from "../../../packages/contract/src/thinking.ts";
import {
	AddAgentRequest,
	type AddAgentResponse,
	type AgentReadinessList,
	CreateDeliveryRequest,
	type DeliveryList,
	PatchContextRequest,
	PostMessageRequest,
	type PostMessageResponse,
	type UploadedImage,
	type User,
	webApi,
} from "../../../packages/contract/src/web-api.ts";
import {
	addAgent,
	admit,
	deliveryAsSeenBy,
	patchContext,
	postMessage,
} from "../decisions.ts";
import {
	createStreamSlots,
	fail,
	type Gate,
	mount,
	notFound,
	refuse,
	streamFrames,
	withBody,
} from "../http.ts";
import {
	imageResponseHeaders,
	magicMatches,
	readImage,
	referencedImageIds,
	removeImage,
	writeImage,
} from "../images.ts";
import type { MachineHub } from "../machines.ts";
import { imageMentionBlock, mentionBlock } from "../mention-block.ts";
import type { Room } from "../room.ts";
import type { Rooms } from "../rooms.ts";
import type { RunScheduler } from "../runs.ts";
import type { SessionKey, Sessions } from "../sessions.ts";
import type { Store } from "../store.ts";

const Cursor = z.coerce.number().int().nonnegative().default(0);
const maxStreamsPerSession = 16;
const maxStreamsPerAccount = 64;
const maxStreams = 2000;

type Seat = {
	user: User;
	room: Room;
	member: HumanMember;
	session: SessionKey;
};

// Thrown inside a post's transaction, so its client ID claim rolls back and
// the ID stays free for the post sent again.
class PostRefused extends Error {
	override name = "PostRefused";
	readonly reason: "bound" | "missing" | "patch" | "thinking";

	constructor(reason: PostRefused["reason"]) {
		super(`The post was refused: ${reason}.`);
		this.reason = reason;
	}
}

export const seatedIn =
	({ rooms, sessions }: { rooms: Rooms; sessions: Sessions }): Gate<[Seat]> =>
	(handler) =>
		sessions.required((c, user, session) => {
			const id = DeliveryId.safeParse(c.req.param("id"));
			const room = id.success ? rooms.get(id.data) : undefined;
			if (room === undefined) return notFound(c);
			const admitted = admit(room.state(), user);
			return admitted.ok
				? handler(c, { user, room, member: admitted.member, session })
				: refuse(c, admitted.rejection);
		});

export const deliveryRoutes = (
	app: Hono,
	{
		store,
		rooms,
		sessions,
		machines,
		scheduler,
		heartbeatMs,
		closing,
		dataDir,
	}: {
		store: Store;
		rooms: Rooms;
		sessions: Sessions;
		machines: MachineHub;
		scheduler: RunScheduler;
		heartbeatMs: number;
		closing: AbortSignal;
		dataDir: string;
	},
) => {
	const streamSlots = createStreamSlots({
		total: maxStreams,
		each: { session: maxStreamsPerSession, account: maxStreamsPerAccount },
	});

	const presenceOf = async (machineId: MachineId): Promise<MachinePresence> => {
		if (machines.isOnline(machineId)) return "online";
		return (await store.machine(machineId)) === undefined
			? "revoked"
			: "offline";
	};

	const admissionsOf = async (members: readonly Member[]) => {
		const presence = new Map<MachineId, Promise<MachinePresence>>();
		const admissions = new Map<MemberId, Admission>();
		for (const member of members) {
			if (member.kind !== "agent" || member.agent.host.kind !== "machine") {
				continue;
			}
			const { machineId, machineName } = member.agent.host;
			const known = presence.get(machineId) ?? presenceOf(machineId);
			presence.set(machineId, known);
			const { runner } = member.agent;
			admissions.set(
				member.id,
				admissionOf(
					machineName,
					runner,
					await known,
					machines.status(machineId).programs[runner],
					machines.mentionable(machineId),
				),
			);
		}
		return admissions;
	};

	const seated = seatedIn({ rooms, sessions });

	mount(
		app,
		webApi.deliveries,
		sessions.required(async (c, user) =>
			c.json({
				deliveries: (await store.deliveries())
					.filter((delivery) => {
						const room = rooms.get(delivery.id);
						return room !== undefined && humanOf(room.state(), user.id);
					})
					.map((delivery) => deliveryAsSeenBy(user, delivery)),
			} satisfies z.infer<typeof DeliveryList>),
		),
	);

	mount(
		app,
		webApi.createDelivery,
		withBody(
			sessions.required,
			CreateDeliveryRequest,
			async (c, body, user) => {
				const created = await rooms.create(user, body);
				if (!created.ok) {
					return created.kind === "workspace_not_a_directory"
						? fail(
								c,
								400,
								"workspace_not_a_directory",
								"workspaceDir must be the absolute path of a directory that exists. A relative path is rejected.",
							)
						: refuse(c, created.rejection);
				}
				return c.json(created.delivery, 201);
			},
		),
	);

	mount(
		app,
		webApi.events,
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
			const stillSeated = async () => {
				const current = await sessions.userBy(session);
				return current !== undefined && admit(room.state(), current).ok;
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
				async ({ push, abort }) => {
					const unwatch = sessions.watch(session, abort);
					const attached = await room.attach(cursor, (event) =>
						push(frame(event)),
					);
					return {
						replay: attached.replay.map(frame),
						detach: () => {
							unwatch();
							attached.unsubscribe();
						},
					};
				},
			);
		}),
	);

	mount(
		app,
		webApi.addAgent,
		withBody(
			seated,
			AddAgentRequest,
			async (c, body, { user, room, member }) => {
				const placed = await store.transaction(async () => {
					const machine =
						body.host.kind === "machine"
							? await store.machine(body.host.machineId)
							: undefined;
					const decision = addAgent(
						room.state(),
						{ member, isAdmin: user.isAdmin },
						body,
						(id) => (machine?.id === id ? machine : undefined),
						(id, runner) =>
							machines.admission(
								id,
								machine?.id === id ? machine.name : "这台机器",
								runner,
							),
					);
					if (!decision.ok) return decision;
					await room.append(decision.events);
					if (body.host.kind === "server") {
						await store.closeInvitesFromNonAdmins(
							room.delivery.id,
							new Date().toISOString(),
						);
					}
					return decision;
				});
				if (!placed.ok) return refuse(c, placed.rejection);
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
		seated(async (c, { room }) => {
			const admissions = await admissionsOf(room.state().members);
			const blocked = [...admissions].flatMap(([memberId, admission]) =>
				blocksMention(admission)
					? [
							{
								memberId,
								state: admission.kind,
								machineName: admission.machineName,
								runner: admission.runner,
								...(admission.problem === undefined
									? {}
									: { problem: admission.problem }),
								hint: admission.hint,
							},
						]
					: [],
			);
			return c.json({ blocked } satisfies AgentReadinessList);
		}),
	);

	mount(
		app,
		webApi.uploadImage,
		seated(async (c, { room }) => {
			const name = imageNameFromHeader(c.req.header(imageNameHeader));
			const declared = ImageMediaType.safeParse(
				c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase(),
			);
			if (!declared.success) {
				return fail(c, 400, "invalid_request", imageSentences.type(name));
			}
			const bytes = new Uint8Array(await c.req.arrayBuffer());
			if (bytes.byteLength > imageLimits.maxBytes) {
				return fail(c, 413, "invalid_request", imageSentences.size(name));
			}
			if (!magicMatches(declared.data, bytes)) {
				return fail(c, 400, "invalid_request", imageSentences.type(name));
			}
			const image = MessageImage.parse({
				id: newId.image(),
				name,
				mediaType: declared.data,
				bytes: bytes.byteLength,
			});
			writeImage(dataDir, room.delivery.id, image, bytes);
			return c.json({ image } satisfies UploadedImage, 201);
		}),
	);

	mount(
		app,
		webApi.image,
		seated(async (c, { room }) => {
			const imageId = ImageId.safeParse(c.req.param("imageId"));
			if (!imageId.success) return notFound(c);
			if (!referencedImageIds(room.state()).has(imageId.data))
				return notFound(c);
			const stored = readImage(dataDir, room.delivery.id, imageId.data);
			if (stored === undefined) return notFound(c);
			return new Response(Uint8Array.from(stored.bytes), {
				status: 200,
				headers: imageResponseHeaders(stored.image),
			});
		}),
	);

	mount(
		app,
		webApi.deleteImage,
		seated(async (c, { room }) => {
			const imageId = ImageId.safeParse(c.req.param("imageId"));
			if (!imageId.success) return notFound(c);
			const outcome = await store.transaction(async () => {
				if (referencedImageIds(room.state()).has(imageId.data)) {
					return "bound" as const;
				}
				removeImage(dataDir, room.delivery.id, imageId.data);
				return "gone" as const;
			});
			return outcome === "bound"
				? fail(
						c,
						409,
						"invalid_request",
						"That image is already part of a message.",
					)
				: c.body(null, 204);
		}),
	);

	mount(
		app,
		webApi.postMessage,
		withBody(
			seated,
			PostMessageRequest,
			async (c, request, { room, member }) => {
				const { body, clientMessageId } = request;
				const requested = request.images ?? [];
				const posted = (messageId: MessageId) =>
					c.json(
						{ messageId } satisfies z.infer<typeof PostMessageResponse>,
						201,
					);
				const key =
					clientMessageId === undefined
						? undefined
						: {
								deliveryId: room.delivery.id,
								authorId: member.id,
								clientMessageId,
							};
				// A repeat is answered even if the post would be refused now.
				const repeated =
					key === undefined ? undefined : await store.messageByClientId(key);
				if (repeated !== undefined) return posted(repeated);
				const { members } = room.state();
				const admissions = await admissionsOf(members);
				const block =
					requested.length > 0
						? imageMentionBlock(members, body, admissions, (machineId) =>
								machines.contractOf(machineId),
							)
						: mentionBlock(members, body, admissions);
				if (block !== null) {
					return refuse(c, { kind: "program_not_ready", hint: block });
				}
				const outcome = await store
					.transaction(async () => {
						const id = newId.message();
						// Claimed before the room is read, so a copy of this post still
						// in flight is waited for and answered as a repeat.
						const holder =
							key === undefined
								? id
								: await store.claimClientMessageId(key, id);
						if (holder !== id) return { id: holder, events: [] };
						const bound = referencedImageIds(room.state());
						const images: MessageImage[] = [];
						for (const imageId of requested) {
							if (
								bound.has(imageId) ||
								images.some((image) => image.id === imageId)
							) {
								throw new PostRefused("bound");
							}
							const stored = readImage(dataDir, room.delivery.id, imageId);
							if (stored === undefined) throw new PostRefused("missing");
							images.push(stored.image);
						}
						const decision = postMessage(
							room.state(),
							member,
							body,
							images,
							request.thinking ?? [],
							id,
						);
						if (!decision.ok) {
							throw new PostRefused(
								decision.reason === "thinking" ? "thinking" : "patch",
							);
						}
						await room.append(decision.events);
						return decision;
					})
					.catch((error: unknown) => {
						if (error instanceof PostRefused) return error.reason;
						throw error;
					});
				if (outcome === "bound") {
					return fail(
						c,
						409,
						"invalid_request",
						"That image is already part of a message.",
					);
				}
				if (outcome === "missing") return notFound(c);
				if (outcome === "thinking") {
					return fail(
						c,
						400,
						"invalid_request",
						"The thinking settings do not match this program and model.",
					);
				}
				if (outcome === "patch") {
					return fail(
						c,
						400,
						"invalid_request",
						"The pupa-context patch in this message does not apply. Read the agreement and send a patch whose fields match it.",
					);
				}
				for (const event of outcome.events) {
					if (event.kind === "run.queued") scheduler.enqueue(room, event.run);
				}
				return posted(outcome.id);
			},
		),
	);

	mount(
		app,
		webApi.patchContext,
		withBody(
			seated,
			PatchContextRequest,
			async (c, { patches, base }, { room, member }) => {
				const written = await store.transaction(async () => {
					const decision = patchContext(room.state(), member, patches, base);
					if (!decision.ok) return decision;
					if (decision.events.length > 0) await room.append(decision.events);
					return decision;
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
				return c.body(null, 204);
			},
		),
	);

	mount(
		app,
		webApi.cancelRun,
		seated((c, { room }) => {
			const runId = RunId.safeParse(c.req.param("runId"));
			if (!runId.success) return notFound(c);
			if (room.state().runs.has(runId.data)) scheduler.cancel(runId.data);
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
			const admission = (await admissionsOf(room.state().members)).get(
				run.agentId,
			);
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
				const live = [...state.runs.values()].some(
					(other) =>
						other.id !== run.id &&
						other.agentId === run.agentId &&
						other.triggerMessageId === run.triggerMessageId &&
						(other.status.kind !== "finished" ||
							other.status.outcome.kind === "succeeded"),
				);
				if (live) return [];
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
						},
					},
				];
			});
			for (const event of written) {
				if (event.kind === "run.queued") scheduler.enqueue(room, event.run);
			}
			return c.body(null, 202);
		}),
	);
};
