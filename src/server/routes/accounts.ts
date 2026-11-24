import { randomBytes } from "node:crypto";
import type { Context, Hono } from "hono";
import type { z } from "zod";
import {
	LoginRequest,
	paths,
	type Session,
	SetupRequest,
	type SignedIn,
	type User,
} from "../../shared/api.ts";
import { newId } from "../../shared/ids.ts";
import type { Services } from "../app.ts";
import { createLoginThrottle, hashPassword, verifyPassword } from "../auth.ts";
import { fail, parseBody } from "../http.ts";

const setupDone = (c: Context) =>
	fail(c, 409, "setup_done", "This server already has an administrator.");

export const accountRoutes = (
	app: Hono,
	{ store, sessions, log }: Services,
) => {
	const throttle = createLoginThrottle({ limit: 5, windowMs: 10 * 60_000 });
	const decoyHash = hashPassword(randomBytes(16).toString("hex"));

	app.get(paths.session, (c) => {
		if (!store.hasUsers()) return c.json({ state: "setup" } satisfies Session);
		const user = sessions.userOf(c);
		return c.json(
			(user === undefined
				? { state: "anonymous" }
				: { state: "signed-in", user }) satisfies Session,
		);
	});

	app.post(paths.setup, async (c) => {
		if (store.hasUsers()) return setupDone(c);
		const body = await parseBody(c, SetupRequest);
		if (!body.ok) return body.response;
		const { email, displayName, password } = body.value;
		const passwordHash = await hashPassword(password);
		const user: User = { id: newId.user(), email, displayName, isAdmin: true };
		const created = store.transaction(() => {
			if (store.hasUsers()) return false;
			store.insertUser({ user, passwordHash }, new Date().toISOString());
			return true;
		});
		if (!created) return setupDone(c);
		sessions.start(c, user);
		log.info("user.created", { userId: user.id, isAdmin: true });
		return c.json({ user } satisfies z.infer<typeof SignedIn>, 201);
	});

	app.post(paths.login, async (c) => {
		const body = await parseBody(c, LoginRequest);
		if (!body.ok) return body.response;
		const { email, password } = body.value;
		if (!throttle.attempt(email)) {
			return fail(
				c,
				429,
				"too_many_attempts",
				"Too many failed sign-ins for this email. Wait 10 minutes and try again.",
			);
		}
		const account = store.accountByEmail(email);
		const valid = await verifyPassword(
			password,
			account?.passwordHash ?? (await decoyHash),
		);
		if (account === undefined || !valid) {
			return fail(
				c,
				401,
				"invalid_credentials",
				"The email or the password is wrong.",
			);
		}
		throttle.succeeded(email);
		sessions.start(c, account.user);
		return c.json({ user: account.user } satisfies z.infer<typeof SignedIn>);
	});

	app.post(
		paths.logout,
		sessions.required((c) => {
			sessions.end(c);
			return c.body(null, 204);
		}),
	);
};
