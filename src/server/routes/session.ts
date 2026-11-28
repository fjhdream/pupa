import type { Hono } from "hono";
import {
	type Session,
	type User,
	webApi,
} from "../../../packages/contract/src/web-api.ts";
import { type EntryKey, isEntryKey } from "../auth.ts";
import { mount } from "../http.ts";
import type { ServerMode } from "../mode.ts";
import type { Sessions } from "../sessions.ts";
import type { Store } from "../store.ts";

export const sessionRoutes = (
	app: Hono,
	{
		store,
		sessions,
		setupCode,
		mode,
	}: {
		store: Store;
		sessions: Sessions;
		setupCode: string | undefined;
		mode: ServerMode["kind"];
	},
) => {
	mount(app, webApi.session, async (c) => {
		if (!(await store.hasUsers())) {
			return c.json({
				state: "setup",
				needsCode: setupCode !== undefined,
			} satisfies Session);
		}
		const user = await sessions.userOf(c);
		return c.json(
			(user === undefined
				? { state: "anonymous", mode }
				: { state: "signed-in", user, mode }) satisfies Session,
		);
	});
};

const entryPath = "/enter";

// The link that signs the local person in on this server.
export const entryUrl = (serverUrl: string, key: EntryKey) => {
	const url = new URL(entryPath, serverUrl);
	url.searchParams.set("key", key);
	return url.href;
};

// Outside /api, so no contract version check refuses the navigation. A
// browser that already holds the person's session keeps it, so opening the
// link again does not pile up sessions.
export const entryRoutes = (
	app: Hono,
	{
		sessions,
		person,
		entryKey,
	}: { sessions: Sessions; person: User; entryKey: EntryKey },
) => {
	app.get(entryPath, async (c) => {
		const given = c.req.query("key");
		if (
			given !== undefined &&
			isEntryKey(given, entryKey) &&
			(await sessions.userOf(c))?.id !== person.id
		) {
			await sessions.start(c, person);
		}
		c.header("Cache-Control", "no-store");
		return c.redirect("/", 302);
	});
};
