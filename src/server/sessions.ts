import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { CookieOptions } from "hono/utils/cookie";
import type { UserId } from "../../packages/contract/src/ids.ts";
import type { User } from "../../packages/contract/src/web-api.ts";
import { hashToken, newToken, SessionToken } from "./auth.ts";
import { unauthenticated } from "./http.ts";
import type { Store } from "./store.ts";

export const sessionCookie = "pupa_session";
const maxAgeSeconds = 30 * 24 * 60 * 60;

export type SessionKey = string;

export type Sessions = ReturnType<typeof createSessions>;

export const createSessions = ({
	store,
	secure,
	onStart,
	onEnd,
	onEnded,
	onKept,
}: {
	store: Store;
	secure: boolean;
	onStart?: (user: User, session: SessionKey) => void;
	onEnd?: (session: SessionKey) => void;
	onEnded?: (userId: UserId) => void;
	onKept?: (userId: UserId, session: SessionKey) => void;
}) => {
	const cookieOptions: CookieOptions = {
		httpOnly: true,
		sameSite: "Lax",
		path: "/",
		secure,
	};
	const streams = new Map<SessionKey, Set<() => void>>();

	const closeStreams = (keys: readonly SessionKey[]) => {
		for (const key of keys) {
			for (const close of streams.get(key) ?? []) close();
			streams.delete(key);
		}
	};

	const keyOf = (c: Context): SessionKey | undefined => {
		const token = SessionToken.safeParse(getCookie(c, sessionCookie)).data;
		return token === undefined ? undefined : hashToken(token);
	};

	const userBy = (key: SessionKey): Promise<User | undefined> =>
		store.userBySession(key, new Date().toISOString());

	const userOf = async (c: Context): Promise<User | undefined> => {
		const key = keyOf(c);
		return key === undefined ? undefined : userBy(key);
	};

	return {
		userOf,
		userBy,
		sessionOf: keyOf,
		start: async (c: Context, user: User) => {
			const replaced = keyOf(c);
			if (replaced !== undefined) {
				await store.deleteSession(replaced);
				closeStreams([replaced]);
			}
			const token = newToken.session();
			const now = new Date();
			await store.insertSession({
				tokenHash: hashToken(token),
				userId: user.id,
				createdAt: now.toISOString(),
				expiresAt: new Date(now.getTime() + maxAgeSeconds * 1000).toISOString(),
			});
			setCookie(c, sessionCookie, token, {
				...cookieOptions,
				maxAge: maxAgeSeconds,
			});
			onStart?.(user, hashToken(token));
		},
		end: async (c: Context) => {
			const key = keyOf(c);
			if (key !== undefined) {
				await store.deleteSession(key);
				closeStreams([key]);
			}
			deleteCookie(c, sessionCookie, cookieOptions);
			if (key !== undefined) onEnd?.(key);
		},
		endAllOf: async (userId: UserId, keep: SessionKey | null = null) => {
			closeStreams(await store.deleteSessionsOf(userId, keep));
			if (keep === null) onEnded?.(userId);
			else onKept?.(userId, keep);
		},
		watch: (key: SessionKey, close: () => void) => {
			const closers = streams.get(key) ?? new Set();
			closers.add(close);
			streams.set(key, closers);
			return () => {
				closers.delete(close);
				if (closers.size === 0 && streams.get(key) === closers) {
					streams.delete(key);
				}
			};
		},
		required:
			(
				handler: (
					c: Context,
					user: User,
					session: SessionKey,
				) => Response | Promise<Response>,
			) =>
			async (c: Context) => {
				const key = keyOf(c);
				const user = key === undefined ? undefined : await userBy(key);
				return key === undefined || user === undefined
					? unauthenticated(c)
					: handler(c, user, key);
			},
	};
};
