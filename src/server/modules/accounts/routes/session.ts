import type { Hono } from "hono";
import { may } from "../../../../../packages/contract/src/orgs.ts";
import {
	type Session,
	webApi,
} from "../../../../../packages/contract/src/web-api.ts";
import type { Callers } from "../../../callers.ts";
import { mount } from "../../../http.ts";
import type { Sessions } from "../sessions.ts";
import type { AccountsStore } from "../store.ts";

export const sessionRoutes = (
	app: Hono,
	{
		store,
		sessions,
		setupCode,
		callers,
	}: {
		store: AccountsStore;
		sessions: Sessions;
		setupCode: string | undefined;
		callers: Callers;
	},
) => {
	mount(app, webApi.session, async (c) => {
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
		return c.json(
			(user === undefined
				? {
						state: "anonymous",
						orgSignup,
					}
				: {
						state: "signed-in",
						user,
						orgSignup,
					}) satisfies Session,
		);
	});
};
