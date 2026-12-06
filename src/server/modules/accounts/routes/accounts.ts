import { randomBytes } from "node:crypto";
import type { Context, Hono } from "hono";
import type { z } from "zod";
import { newId } from "../../../../../packages/contract/src/ids.ts";
import {
	ChangePasswordRequest,
	LoginRequest,
	SetupRequest,
	type SignedIn,
	type User,
	webApi,
} from "../../../../../packages/contract/src/web-api.ts";
import type { Logger } from "../../../../runtime/log.ts";
import { fail, mount, parseBody, unauthenticated } from "../../../http.ts";
import { isSetupCode, type Passwords, type Throttle } from "../auth.ts";
import type { Sessions } from "../sessions.ts";
import type { AccountsStore } from "../store.ts";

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
		setupCodeTtlMs,
		log,
	}: {
		store: AccountsStore;
		sessions: Sessions;
		passwords: Passwords;
		throttle: Throttle;
		setupCode: string | undefined;
		setupCodeTtlMs?: number;
		log: Logger;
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
		const valid = await throttle.attempt("setup", async () => {
			const candidates = new Set([
				setupCode,
				...(await store.activeSetupCodes(
					new Date().toISOString(),
					setupCodeTtlMs,
				)),
			]);
			let matched = false;
			for (const candidate of candidates) {
				if (isSetupCode(given, candidate)) matched = true;
			}
			return matched;
		});
		return valid
			? undefined
			: fail(
					c,
					403,
					"forbidden",
					"The setup code is wrong. Copy it again from the server's log.",
				);
	};

	mount(app, webApi.setup, async (c) => {
		if (await store.hasUsers()) return setupDone(c);
		const body = await parseBody(c, SetupRequest);
		if (!body.ok) return body.response;
		const { email, displayName, password, code } = body.value;
		const refusal = await setupCodeRefusal(c, code);
		if (refusal !== undefined) return refusal;
		const passwordHash = await passwords.hash(password);
		const user: User = { id: newId.user(), email, displayName, isAdmin: true };
		const created = await store.createInitialAdmin(
			{ user, passwordHash },
			new Date().toISOString(),
		);
		if (!created) return setupDone(c);
		await sessions.start(c, user);
		log.info("user.created", { userId: user.id, isAdmin: true });
		return c.json({ user } satisfies z.infer<typeof SignedIn>, 201);
	});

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
