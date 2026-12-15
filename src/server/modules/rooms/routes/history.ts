import type { Context, Hono } from "hono";
import { z } from "zod";
import type { TimelineEvent } from "../../../../../packages/contract/src/events.ts";
import {
	contractHeader,
	contractQuery,
	versionOf,
} from "../../../../../packages/contract/src/version.ts";
import {
	type MessagePage,
	type MessageReference,
	messagePageSize,
	type StepPage,
	type StepReference,
	webApi,
} from "../../../../../packages/contract/src/web-api.ts";
import type { EventStream } from "../../../event-stream.ts";
import {
	createStreamSlots,
	type Frame,
	fail,
	type Gate,
	mount,
	streamFrames,
} from "../../../http.ts";
import { timeSpan, timeSync } from "../../../timing.ts";
import type { Sessions } from "../../accounts/index.ts";
import {
	projectMessageForLegacyWeb,
	supportsWebMultimodal,
} from "../../images/index.ts";
import type { RoomsStore } from "../store.ts";
import type { ReadSeat } from "./deliveries.ts";

const Cursor = z.coerce.number().int().nonnegative().default(0);
const maxStreamsPerSession = 16;
const maxStreamsPerAccount = 64;
const maxStreams = 2000;
const maxPrefixes = 4;
const maxPrefixBytes = 512 * 1024;

const clientSupportsMultimodal = (c: Context): boolean =>
	supportsWebMultimodal(
		versionOf(c.req.header(contractHeader) ?? c.req.query(contractQuery)),
	);

const frame = (
	event: TimelineEvent,
	through = 0,
	pageSteps = false,
	multimodal = true,
): Frame => {
	const { deliveryId, seq, at } = event;
	let data: TimelineEvent | MessageReference | StepReference = event;
	if (seq <= through && event.kind === "message.posted") {
		data = {
			kind: "message.ref",
			deliveryId,
			seq,
			at,
			id: event.message.id,
			authorId: event.message.authorId,
		};
	} else if (!multimodal && event.kind === "message.posted") {
		const message = projectMessageForLegacyWeb(event.message);
		if (message !== event.message) data = { ...event, message };
	} else if (seq <= through && pageSteps && event.kind === "run.progress") {
		const { step } = event;
		if (step.kind === "note" && step.text.length > 512) {
			data = { ...event, kind: "step.ref", step: { kind: "note" } };
		} else if (step.kind === "tool" && step.summary.length > 512) {
			data = {
				...event,
				kind: "step.ref",
				step: { kind: "tool", callId: step.callId, tool: step.tool },
			};
		}
	}
	return { id: String(seq), data: JSON.stringify(data) };
};

export const historyRoutes = (
	app: Hono,
	{
		store,
		readSeated,
		sessions,
		eventStream,
		heartbeatMs,
		closing,
	}: {
		store: RoomsStore;
		readSeated: Gate<[ReadSeat]>;
		sessions: Sessions;
		eventStream: EventStream;
		heartbeatMs: number;
		closing: AbortSignal;
	},
) => {
	const streamSlots = createStreamSlots({
		total: maxStreams,
		each: { session: maxStreamsPerSession, account: maxStreamsPerAccount },
	});
	// Only complete append-only pages outside the full-text tail can be reused.
	const prefixes = new Map<
		TimelineEvent["deliveryId"],
		{ pages: Frame[][]; bytes: number }
	>();
	const remember = (
		page: TimelineEvent[],
		frames: Frame[],
		through: number,
	) => {
		const first = page[0];
		if (!first || page.length !== messagePageSize) return;
		const prefix = prefixes.get(first.deliveryId) ?? { pages: [], bytes: 0 };
		const offset = prefix.pages.length * messagePageSize;
		if (
			offset + page.length > through ||
			first.seq !== offset + 1 ||
			prefix.pages.length >= 16
		)
			return;
		let bytes = prefix.bytes;
		for (const [i, frame] of frames.entries()) {
			if (page[i]?.seq !== offset + i + 1 || frame.data.length > 2048) return;
			// Charge two bytes per JS code unit, even for ASCII.
			bytes += 2 * (frame.data.length + (frame.id?.length ?? 0));
		}
		if (bytes > maxPrefixBytes) return;
		prefix.pages.push(frames);
		prefix.bytes = bytes;
		prefixes.set(first.deliveryId, prefix);
		if (prefixes.size > maxPrefixes) {
			const oldest = prefixes.keys().next().value;
			if (oldest !== undefined) prefixes.delete(oldest);
		}
	};

	const pageOf = (
		select: (
			events: TimelineEvent[],
			multimodal: boolean,
		) => MessagePage | StepPage,
	) =>
		readSeated(async (c, { delivery }) => {
			const after = Cursor.safeParse(c.req.query("after"));
			if (!after.success)
				return fail(
					c,
					400,
					"invalid_request",
					"after must be a non-negative integer.",
				);
			const page = await store.eventsAfter(
				delivery.id,
				after.data,
				messagePageSize,
			);
			return c.json(
				select(
					page.filter((event) => event.seq <= after.data + messagePageSize),
					clientSupportsMultimodal(c),
				),
			);
		});
	mount(
		app,
		webApi.messagePage,
		pageOf((events, multimodal) => ({
			messages: events.flatMap((event) =>
				event.kind === "message.posted"
					? [
							{
								seq: event.seq,
								message: multimodal
									? event.message
									: projectMessageForLegacyWeb(event.message),
							},
						]
					: [],
			),
		})),
	);
	mount(
		app,
		webApi.stepPage,
		pageOf((events) => ({
			steps: events.flatMap((event) =>
				event.kind === "run.progress"
					? [{ seq: event.seq, runId: event.runId, step: event.step }]
					: [],
			),
		})),
	);
	mount(
		app,
		webApi.events,
		readSeated((c, { user, delivery, session }) => {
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
			const stillSeated = async () => {
				const current = await sessions.userBy(session);
				if (current === undefined) return false;
				const seat = await store.roomSeat(delivery.id, current.id);
				return seat !== "not_found" && seat !== "not_member";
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
					const multimodal = clientSupportsMultimodal(c);
					const paged = c.req.query("history") === "paged";
					const pageSteps = paged && c.req.query("steps") === "paged";
					const reusable = multimodal && pageSteps && cursor === 0;
					// Snapshot the same prefix for replay and the subscription cursor.
					const cached = reusable
						? prefixes.get(delivery.id)?.pages.slice()
						: undefined;
					const start = cached ? cached.length * messagePageSize : cursor;
					const sub = eventStream.subscribe(delivery.id, start, (event) =>
						push(frame(event, 0, false, multimodal)),
					);
					const unwatch = sessions.watch(session, abort);
					const detach = () => {
						unwatch();
						sub.unsubscribe();
					};
					try {
						const latest = paged ? await store.latestEventSeq(delivery.id) : 0;
						const through = latest - messagePageSize;
						const nextPage = async () => (await sub.replay.next()).value ?? [];
						const encode = (page: TimelineEvent[]) => {
							const frames = page.map((event) =>
								frame(event, through, pageSteps, multimodal),
							);
							if (reusable) remember(page, frames, through);
							return frames;
						};
						const nextReplay = async () =>
							cached?.shift() ?? encode(await nextPage());
						let replay = cached?.shift();
						if (!replay) {
							const first = await timeSpan(
								c.req.raw,
								"replay_db",
								nextPage,
								(page) => `n=${page.length}`,
							);
							replay = timeSync(c.req.raw, "replay_encode", () =>
								encode(first),
							);
						}
						return {
							replay: paged
								? [{ event: "history", data: String(latest) }, ...replay]
								: replay,
							nextReplay,
							detach,
						};
					} catch (error) {
						detach();
						throw error;
					}
				},
			);
		}),
	);
};
