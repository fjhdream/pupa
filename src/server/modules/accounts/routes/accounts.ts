import { randomBytes } from "node:crypto";
import type { Context, Hono } from "hono";
import type { z } from "zod";
import {
	ChangePasswordRequest,
	LoginRequest,
	type SignedIn,
	webApi,
} from "../../../../../packages/contract/src/web-api.ts";
import type { Logger } from "../../../../runtime/log.ts";
import { fail, mount, parseBody, unauthenticated } from "../../../http.ts";
import type { Passwords, Throttle } from "../auth.ts";
import type { Sessions } from "../sessions.ts";
import type { AccountsStore } from "../store.ts";

const wrongCurrentPassword = (c: Context) =>
	fail(c, 401, "invalid_credentials", "The current password is wrong.");

export const accountRoutes = (
	app: Hono,
	{
		store,
		sessions,
		passwords,
		throttle,
		log,
	}: {
		store: AccountsStore;
		sessions: Sessions;
		passwords: Passwords;
		throttle: Throttle;
		log: Logger;
	},
) => {
	const decoyHash = passwords.hash(randomBytes(16).toString("hex"));

	mount(app, webApi.login, async (c) => {
		const body = await parseBody(c, LoginRequest);
		if (!body.ok) return body.response;
		const { email, password } = body.value;
		let account: Awaited<ReturnType<AccountsStore["accountByEmail"]>>;
		const valid = await throttle.attempt(email, async () => {
			account = await store.accountByEmail(email);
			const matches = await passwords.verify(
				password,
				account?.passwordHash ?? (await decoyHash),
			);
			return account !== undefined && matches;
		});
		const verified = valid ? account : undefined;
		const user =
			verified &&
			(await store.transaction("accounts", async () => {
				const current = await store.accountById(verified.user.id);
				if (current?.passwordHash !== verified.passwordHash) return undefined;
				await sessions.start(c, current.user);
				return current.user;
			}));
		if (user === undefined) {
			return fail(
				c,
				401,
				"invalid_credentials",
				"The email or the password is wrong.",
			);
		}
		return c.json({ user } satisfies z.infer<typeof SignedIn>);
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
			const outcome = await store.transaction("accounts", async () => {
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
};
