import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { CookieOptions } from "hono/utils/cookie";
import type { User } from "../shared/api.ts";
import { hashToken, newToken, SessionToken } from "./auth.ts";
import { unauthenticated } from "./http.ts";
import type { Store } from "./store.ts";

export const sessionCookie = "pupa_session";
const maxAgeSeconds = 30 * 24 * 60 * 60;

export type Sessions = ReturnType<typeof createSessions>;

export const createSessions = ({
	store,
	secure,
}: {
	store: Store;
	secure: boolean;
}) => {
	const cookieOptions: CookieOptions = {
		httpOnly: true,
		sameSite: "Lax",
		path: "/",
		secure,
	};

	const tokenOf = (c: Context) =>
		SessionToken.safeParse(getCookie(c, sessionCookie)).data;

	const userOf = (c: Context): User | undefined => {
		const token = tokenOf(c);
		return token === undefined
			? undefined
			: store.userBySession(hashToken(token), new Date().toISOString());
	};

	return {
		userOf,
		start: (c: Context, user: User) => {
			const token = newToken.session();
			const now = new Date();
			store.insertSession({
				tokenHash: hashToken(token),
				userId: user.id,
				createdAt: now.toISOString(),
				expiresAt: new Date(now.getTime() + maxAgeSeconds * 1000).toISOString(),
			});
			setCookie(c, sessionCookie, token, {
				...cookieOptions,
				maxAge: maxAgeSeconds,
			});
		},
		end: (c: Context) => {
			const token = tokenOf(c);
			if (token !== undefined) store.deleteSession(hashToken(token));
			deleteCookie(c, sessionCookie, cookieOptions);
		},
		required:
			(handler: (c: Context, user: User) => Response | Promise<Response>) =>
			(c: Context) => {
				const user = userOf(c);
				return user === undefined ? unauthenticated(c) : handler(c, user);
			},
	};
};
