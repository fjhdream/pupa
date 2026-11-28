import { randomBytes } from "node:crypto";
import type { Context, Hono } from "hono";
import type { z } from "zod";
import { newId } from "../../../packages/contract/src/ids.ts";
import {
	ChangePasswordRequest,
	type DesktopReconnect,
	LoginRequest,
	type Session,
	SetupRequest,
	type SignedIn,
	type User,
	webApi,
} from "../../../packages/contract/src/web-api.ts";
import type { Logger } from "../../runtime/log.ts";
import { isSetupCode, type Passwords, type Throttle } from "../auth.ts";
import { fail, mount, notFound, parseBody, unauthenticated } from "../http.ts";
import type { LocalComputer } from "../local-computer.ts";
import type { Sessions } from "../sessions.ts";
import type { Store } from "../store.ts";

const setupDone = (c: Context) =>
	fail(
		c,
		409,
		"setup_done",
		"This server already has an administrator. Sign in. The server does not create another one.",
	);

const wrongCurrentPassword = (c: Context) =>
	fail(c, 401, "invalid_credentials", "The current password is wrong.");

export const accountRoutes = (
	app: Hono,
	{
		store,
		sessions,
		passwords,
		throttle,
		setupCode,
		log,
		localComputer,
	}: {
		store: Store;
		sessions: Sessions;
		passwords: Passwords;
		throttle: Throttle;
		setupCode: string | undefined;
		log: Logger;
		localComputer?: LocalComputer;
	},
) => {
	const decoyHash = passwords.hash(randomBytes(16).toString("hex"));

	const setupCodeRefusal = async (c: Context, given: string | undefined) => {
		if (setupCode === undefined) return undefined;
		if (given === undefined) {
			return fail(
				c,
				403,
				"forbidden",
				"Enter the setup code that the server wrote to its log when it started.",
			);
		}
		const valid = await throttle.attempt("setup", async () =>
			isSetupCode(given, setupCode),
		);
		return valid
			? undefined
			: fail(
					c,
					403,
					"forbidden",
					"The setup code is wrong. Copy it again from the server's log.",
				);
	};

	mount(app, webApi.session, async (c) => {
		if (!(await store.hasUsers())) {
			return c.json({
				state: "setup",
				needsCode: setupCode !== undefined,
			} satisfies Session);
		}
		const session = sessions.sessionOf(c);
		const user =
			session === undefined ? undefined : await sessions.userBy(session);
		if (session !== undefined && user !== undefined) {
			localComputer?.signedIn(user, session);
		} else if (session !== undefined) {
			localComputer?.signedOut({ session });
		}
		return c.json(
			(user === undefined
				? { state: "anonymous", mode: "shared" }
				: { state: "signed-in", user, mode: "shared" }) satisfies Session,
		);
	});

	mount(app, webApi.setup, async (c) => {
		if (await store.hasUsers()) return setupDone(c);
		const body = await parseBody(c, SetupRequest);
		if (!body.ok) return body.response;
		const { email, displayName, password, code } = body.value;
		const refusal = await setupCodeRefusal(c, code);
		if (refusal !== undefined) return refusal;
		const passwordHash = await passwords.hash(password);
		const user: User = { id: newId.user(), email, displayName, isAdmin: true };
		const created = await store.transaction(async () => {
			if (await store.hasUsers()) return false;
			await store.insertUser({ user, passwordHash }, new Date().toISOString());
			return true;
		});
		if (!created) return setupDone(c);
		await sessions.start(c, user);
		log.info("user.created", { userId: user.id, isAdmin: true });
		return c.json({ user } satisfies z.infer<typeof SignedIn>, 201);
	});

	mount(app, webApi.login, async (c) => {
		const body = await parseBody(c, LoginRequest);
		if (!body.ok) return body.response;
		const { email, password } = body.value;
		const account = await store.accountByEmail(email);
		const valid = await throttle.attempt(email, async () => {
			const matches = await passwords.verify(
				password,
				account?.passwordHash ?? (await decoyHash),
			);
			return account !== undefined && matches;
		});
		const verified = valid ? account : undefined;
		const current = verified && (await store.accountById(verified.user.id));
		if (
			verified === undefined ||
			current?.passwordHash !== verified.passwordHash
		) {
			return fail(
				c,
				401,
				"invalid_credentials",
				"The email or the password is wrong.",
			);
		}
		await sessions.start(c, current.user);
		return c.json({ user: current.user } satisfies z.infer<typeof SignedIn>);
	});

	mount(
		app,
		webApi.logout,
		sessions.required(async (c) => {
			await sessions.end(c);
			return c.body(null, 204);
		}),
	);

	mount(
		app,
		webApi.changePassword,
		sessions.required(async (c, user, session) => {
			const body = await parseBody(c, ChangePasswordRequest);
			if (!body.ok) return body.response;
			const account = await store.accountById(user.id);
			if (account === undefined) return unauthenticated(c);
			const valid = await throttle.attempt(user.email, () =>
				passwords.verify(body.value.current, account.passwordHash),
			);
			if (!valid) return wrongCurrentPassword(c);
			const nextHash = await passwords.hash(body.value.next);
			const outcome = await store.transaction(async () => {
				if ((await sessions.userBy(session)) === undefined) return "signed_out";
				if (
					!(await store.replacePasswordHash(
						user.id,
						account.passwordHash,
						nextHash,
					))
				) {
					return "replaced_meanwhile";
				}
				await sessions.endAllOf(user.id, session);
				return "changed";
			});
			if (outcome === "signed_out") return unauthenticated(c);
			if (outcome === "replaced_meanwhile") return wrongCurrentPassword(c);
			log.info("user.password_changed", { userId: user.id });
			return c.body(null, 204);
		}),
	);

	mount(
		app,
		webApi.desktopReconnect,
		sessions.required((c, user) =>
			c.json({
				needed: localComputer?.reconnectNeeded(user.id) ?? false,
			} satisfies DesktopReconnect),
		),
	);

	mount(
		app,
		webApi.reconnectDesktop,
		sessions.required((c, user) => {
			if (
				localComputer === undefined ||
				!localComputer.reconnectNeeded(user.id)
			) {
				return notFound(c);
			}
			localComputer.reconnect(user);
			return c.body(null, 204);
		}),
	);
};
