import { EventBody } from "../../packages/contract/src/events.ts";

// Events are stored as JSON text and never rewritten. Every read goes through
// here, so when an event's shape changes, the code that turns an old stored
// shape into the current one lives in one place. Today every stored shape is
// current, so nothing is converted.
const upcast = (payload: unknown): unknown => payload;

export const readStoredEvent = (payload: unknown): EventBody =>
	EventBody.parse(upcast(payload));
