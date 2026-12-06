import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { CookieOptions } from "hono/utils/cookie";
import type { UserId } from "../../../../packages/contract/src/ids.ts";
import type { User } from "../../../../packages/contract/src/web-api.ts";
import type { EventStream } from "../../event-stream.ts";
import { unauthenticated } from "../../http.ts";
import type { SignIns } from "../../local-computer.ts";
import { timeSpan } from "../../timing.ts";
import { hashToken, newToken, SessionToken } from "./auth.ts";
import type { AccountsStore } from "./store.ts";

export const sessionCookie = "pupa_session";
const maxAgeSeconds = 30 * 24 * 60 * 60;

export type SessionKey = string;

export type Sessions = ReturnType<typeof createSessions>;

export const createSessions = ({
	store,
	secure,
	signIns,
	eventStream,
}: {
	store: AccountsStore;
	secure: boolean;
	signIns: SignIns | undefined;
	eventStream?: EventStream;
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

	const notifyRevoked = async (keys: readonly SessionKey[]) => {
		if (keys.length === 0) return;
		closeStreams(keys);
		await eventStream?.publishControl({
			kind: "sessions.revoked",
			sessionKeys: [...keys],
		});
	};

	const unsubscribeControl = eventStream?.onControl((signal) => {
		if (signal.kind === "sessions.revoked") {
			closeStreams(signal.sessionKeys);
		}
	});

	const keyOf = (c: Context): SessionKey | undefined => {
		const token = SessionToken.safeParse(getCookie(c, sessionCookie)).data;
		return token === undefined ? undefined : hashToken(token);
	};

	const userBy = (key: SessionKey): Promise<User | undefined> =>
		store.userBySession(key, new Date().toISOString());

	const userOf = async (c: Context): Promise<User | undefined> => {
		const key = keyOf(c);
		return key === undefined
			? undefined
			: timeSpan(c.req.raw, "auth", () => userBy(key));
	};

	return {
		userOf,
		userBy,
		sessionOf: keyOf,
		start: async (c: Context, user: User) => {
			const replaced = keyOf(c);
			if (replaced !== undefined) {
				await store.deleteSession(replaced);
				await notifyRevoked([replaced]);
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
			signIns?.signedIn(user, hashToken(token));
		},
		end: async (c: Context) => {
			const key = keyOf(c);
			if (key !== undefined) {
				await store.deleteSession(key);
				await notifyRevoked([key]);
			}
			deleteCookie(c, sessionCookie, cookieOptions);
			if (key !== undefined) signIns?.signedOut({ session: key });
		},
		endAllOf: async (userId: UserId, keep: SessionKey | null = null) => {
			const deleted = await store.deleteSessionsOf(userId, keep);
			await notifyRevoked(deleted);
			if (keep === null) signIns?.signedOut({ user: userId });
			else signIns?.keptSession(userId, keep);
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
		close: () => {
			unsubscribeControl?.();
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
				const user =
					key === undefined
						? undefined
						: await timeSpan(c.req.raw, "auth", () => userBy(key));
				return key === undefined || user === undefined
					? unauthenticated(c)
					: handler(c, user, key);
			},
	};
};
