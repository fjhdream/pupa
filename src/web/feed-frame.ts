import {
	EventEnvelope,
	type TimelineEvent,
} from "../../packages/contract/src/events.ts";
import { webApi } from "../../packages/contract/src/web-api.ts";

// What the room feed makes of one frame. A frame with a valid envelope but a
// body this page cannot read comes from a newer server: the page skips it,
// keeps its place in the stream, and asks the person to refresh.
export type FeedFrame =
	| { kind: "event"; event: TimelineEvent }
	| { kind: "unrecognized"; seq: number }
	| { kind: "malformed" };

export const readFeedFrame = (data: string): FeedFrame => {
	let json: unknown;
	try {
		json = JSON.parse(data);
	} catch {
		return { kind: "malformed" };
	}
	const event = webApi.events.reply.safeParse(json);
	if (event.success) return { kind: "event", event: event.data };
	const envelope = EventEnvelope.safeParse(json);
	return envelope.success
		? { kind: "unrecognized", seq: envelope.data.seq }
		: { kind: "malformed" };
};
