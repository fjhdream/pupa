import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import type { ApiError, ApiErrorCode } from "../shared/api.ts";
import type { Rejection } from "./decisions.ts";

export const heartbeatMs = 25_000;

export const fail = (
	c: Context,
	status: ContentfulStatusCode,
	code: ApiErrorCode,
	message: string,
) => c.json({ error: { code, message } } satisfies ApiError, status);

export const notFound = (c: Context) =>
	fail(c, 404, "not_found", `Nothing is at ${c.req.method} ${c.req.path}.`);

export const unauthenticated = (c: Context) =>
	fail(c, 401, "unauthenticated", "Sign in first.");

const readJson = async (c: Context): Promise<unknown> => {
	try {
		return await c.req.json<unknown>();
	} catch {
		return undefined;
	}
};

export const parseBody = async <T>(
	c: Context,
	schema: z.ZodType<T>,
): Promise<{ ok: true; value: T } | { ok: false; response: Response }> => {
	const parsed = schema.safeParse(await readJson(c));
	return parsed.success
		? { ok: true, value: parsed.data }
		: {
				ok: false,
				response: fail(
					c,
					400,
					"invalid_request",
					z.prettifyError(parsed.error),
				),
			};
};

export const refuse = (c: Context, rejection: Rejection) => {
	switch (rejection.kind) {
		case "not_member":
			return notFound(c);
		case "owner_only":
			return fail(
				c,
				403,
				"forbidden",
				`Only the delivery's owner can ${rejection.action}.`,
			);
		case "admin_only":
			return fail(
				c,
				403,
				"forbidden",
				`Only an administrator can ${rejection.action}.`,
			);
		case "machine_unavailable":
			return fail(
				c,
				403,
				"forbidden",
				"Choose one of your own machines that is not revoked.",
			);
		case "handle_taken":
			return fail(
				c,
				409,
				"handle_taken",
				`@${rejection.handle} is already a member of this delivery.`,
			);
		case "already_member":
			return fail(
				c,
				409,
				"invite_not_usable",
				`${rejection.email} is already a member of this delivery.`,
			);
		case "invite_closed":
			return fail(
				c,
				410,
				"invite_not_usable",
				rejection.state === "accepted"
					? "This invite has already been used."
					: "This invite has expired. Ask the delivery's owner for a new one.",
			);
		case "wrong_account":
			return fail(
				c,
				403,
				"forbidden",
				"This invite is for another email address. Sign in with that address to accept it.",
			);
		case "email_taken":
			return fail(
				c,
				409,
				"email_taken",
				"An account with this email already exists. Sign in to accept the invite.",
			);
		default: {
			const _exhaustive: never = rejection;
			return _exhaustive;
		}
	}
};

export type Frame = { id?: string; data: string };

export const streamFrames = (
	c: Context,
	closing: AbortSignal,
	attach: (push: (frame: Frame) => void, close: () => void) => () => void,
) =>
	streamSSE(c, async (stream) => {
		let queue: Frame[] = [];
		let wake = () => {};
		const close = () => stream.abort();
		stream.onAbort(() => wake());
		const detach = attach((frame) => {
			queue.push(frame);
			wake();
		}, close);
		closing.addEventListener("abort", close, { once: true });
		const heartbeat = setInterval(() => {
			void stream.write(": heartbeat\n\n");
		}, heartbeatMs);
		try {
			while (!stream.aborted && !closing.aborted) {
				if (queue.length === 0) {
					await new Promise<void>((resolve) => {
						wake = resolve;
					});
					continue;
				}
				const batch = queue;
				queue = [];
				for (const frame of batch) await stream.writeSSE(frame);
			}
		} finally {
			clearInterval(heartbeat);
			closing.removeEventListener("abort", close);
			detach();
		}
	});
