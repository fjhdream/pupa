import type { Hono } from "hono";
import { may } from "../../../../../packages/contract/src/orgs.ts";
import {
	type Session,
	webApi,
} from "../../../../../packages/contract/src/web-api.ts";
import type { Callers } from "../../../callers.ts";
import { mount } from "../../../http.ts";
import type { Sessions } from "../sessions.ts";

export const sessionRoutes = (
	app: Hono,
	{
		sessions,
		callers,
	}: {
		sessions: Sessions;
		callers: Callers;
	},
) => {
	mount(app, webApi.session, async (c) => {
		const orgSignup = may("createOrg", callers.of(undefined));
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
