import { EventBody } from "../../packages/contract/src/events.ts";

// Events are stored as JSON text and never rewritten. Every read goes through
// here, so when an event's shape changes, the code that turns an old stored
// shape into the current one lives in one place.
const stripDatabaseCredential = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(stripDatabaseCredential);
	if (value === null || typeof value !== "object") return value;
	const next: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) {
		next[key] =
			key === "allowEnv" && Array.isArray(item)
				? item.filter(
						(name) =>
							typeof name !== "string" || name.toUpperCase() !== "DATABASE_URL",
					)
				: stripDatabaseCredential(item);
	}
	return next;
};

const upcast = (payload: unknown): unknown => stripDatabaseCredential(payload);

export const readStoredEvent = (payload: unknown): EventBody =>
	EventBody.parse(upcast(payload));
