import type { Hono } from "hono";
import { may } from "../../../packages/contract/src/orgs.ts";
import {
	type Session,
	type User,
	webApi,
} from "../../../packages/contract/src/web-api.ts";
import { type EntryKey, isEntryKey } from "../auth.ts";
import type { Callers } from "../callers.ts";
import { mount } from "../http.ts";
import type { SignIns } from "../local-computer.ts";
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
		signIns,
		callers,
	}: {
		store: Store;
		sessions: Sessions;
		setupCode: string | undefined;
		mode: ServerMode["kind"];
		signIns: SignIns | undefined;
		callers: Callers;
	},
) => {
	mount(app, webApi.session, async (c) => {
		// Whether someone not signed in may start an org, which is signing up.
		const orgSignup = may("createOrg", callers.of(undefined));
		if (!(await store.hasUsers())) {
			return c.json({
				state: "setup",
				needsCode: setupCode !== undefined,
				orgSignup,
			} satisfies Session);
		}
		const session = sessions.sessionOf(c);
		const user =
			session === undefined ? undefined : await sessions.userBy(session);
		// An app that opens with a session it kept from before signs in again.
		if (session !== undefined && user !== undefined) {
			signIns?.signedIn(user, session);
		} else if (session !== undefined) {
			signIns?.signedOut({ session });
		}
		return c.json(
			(user === undefined
				? { state: "anonymous", mode, orgSignup }
				: { state: "signed-in", user, mode, orgSignup }) satisfies Session,
		);
	});
};

const entryPath = "/enter";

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
