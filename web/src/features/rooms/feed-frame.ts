import { formatTextUtf8Bytes } from "@pupa/contract/diagnostics/utf8.ts";
import { EventEnvelope, type TimelineEvent } from "@pupa/contract/events.ts";
import { webApi } from "@pupa/contract/web-api.ts";

export type FeedFrame =
	| { kind: "event"; event: TimelineEvent }
	| { kind: "unrecognized"; seq: number; eventKind?: string }
	| { kind: "malformed"; byteLength: number; snippet: string };

const SNIPPET_LIMIT = 160;
const TOKEN_SCRUB_RE =
	/(?:pss|pek|pmt|inv)_[A-Za-z0-9_-]{8,}|\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi;

const malformedMeta = (data: string) => ({
	byteLength: formatTextUtf8Bytes(data),
	snippet: data
		.replace(/\s+/g, " ")
		.trim()
		.replace(TOKEN_SCRUB_RE, "[REDACTED]")
		.slice(0, SNIPPET_LIMIT),
});

export const readFeedFrame = (data: string): FeedFrame => {
	let json: unknown;
	try {
		json = JSON.parse(data);
	} catch {
		return { kind: "malformed", ...malformedMeta(data) };
	}
	const event = webApi.events.reply.safeParse(json);
	if (event.success) return { kind: "event", event: event.data };
	const envelope = EventEnvelope.safeParse(json);
	if (!envelope.success) {
		return { kind: "malformed", ...malformedMeta(data) };
	}
	const rawKind =
		json !== null &&
		typeof json === "object" &&
		typeof (json as Record<string, unknown>).kind === "string"
			? ((json as Record<string, unknown>).kind as string)
			: undefined;
	return rawKind !== undefined
		? { kind: "unrecognized", seq: envelope.data.seq, eventKind: rawKind }
		: { kind: "unrecognized", seq: envelope.data.seq };
};
