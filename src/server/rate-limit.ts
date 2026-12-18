import type { Http2Bindings, HttpBindings } from "@hono/node-server";
import type { Context } from "hono";
import { fail } from "./http.ts";
import type { MaintenanceStore } from "./maintenance-store.ts";

const hourMs = 60 * 60 * 1000;

export interface SignupRateLimiter {
	checkSignup(c: Context): Promise<Response | undefined>;
	checkCreateOrg(c: Context, userId: string): Promise<Response | undefined>;
}

function normalizeClientIp(raw: string | undefined): string {
	if (raw === undefined) {
		return "unknown";
	}
	const trimmed = raw.trim().toLowerCase();
	if (trimmed === "") {
		return "unknown";
	}
	const unmapped = trimmed.startsWith("::ffff:") ? trimmed.slice(7) : trimmed;
	return unmapped.slice(0, 64);
}

export function clientIpFromContext(
	c: Context,
	trustProxyHeaders: boolean,
): string {
	if (trustProxyHeaders) {
		const forwarded = c.req.header("x-forwarded-for");
		if (forwarded !== undefined) {
			const parts = forwarded
				.split(",")
				.map((part) => part.trim())
				.filter((part) => part !== "");
			// Reverse proxies such as Railway append the peer IP at the end;
			// reading the rightmost entry prevents client header spoofing.
			const rightmost = parts.at(-1);
			if (rightmost !== undefined) {
				return normalizeClientIp(rightmost);
			}
		}
		const realIp = c.req.header("x-real-ip");
		if (realIp !== undefined && realIp.trim() !== "") {
			return normalizeClientIp(realIp);
		}
	}
	const bindings: HttpBindings | Http2Bindings | undefined = c.env;
	return normalizeClientIp(bindings?.incoming?.socket.remoteAddress);
}

export function createSignupRateLimiter({
	store,
	maxPerHour,
	trustProxyHeaders,
	windowMs = hourMs,
	now = () => Date.now(),
}: {
	store: Pick<MaintenanceStore, "consumeRateLimit">;
	maxPerHour: number;
	trustProxyHeaders: boolean;
	windowMs?: number;
	now?: () => number;
}): SignupRateLimiter {
	if (maxPerHour <= 0) {
		return {
			checkSignup: async () => undefined,
			checkCreateOrg: async () => undefined,
		};
	}
	const globalMax = Math.max(maxPerHour * 10, 200);

	interface RateLimitBucket {
		key: string;
		max: number;
	}

	async function enforce(
		c: Context,
		keys: readonly RateLimitBucket[],
	): Promise<Response | undefined> {
		const currentMs = now();
		const windowStartMs = Math.floor(currentMs / windowMs) * windowMs;
		const windowStartIso = new Date(windowStartMs).toISOString();
		const retryAfterSeconds = Math.max(
			1,
			Math.ceil((windowStartMs + windowMs - currentMs) / 1000),
		);
		for (const item of keys) {
			const verdict = await store.consumeRateLimit({
				key: item.key,
				windowStartIso,
				max: item.max,
			});
			if (!verdict.allowed) {
				c.header("Retry-After", String(retryAfterSeconds));
				return fail(
					c,
					429,
					"too_many_attempts",
					"Too many sign-up or team creation attempts. Wait a moment and try again.",
				);
			}
		}
		return undefined;
	}

	return {
		checkSignup: (c) => {
			const ip = clientIpFromContext(c, trustProxyHeaders);
			return enforce(c, [
				{ key: `signup:ip:${ip}`, max: maxPerHour },
				{ key: "signup:global", max: globalMax },
			]);
		},
		checkCreateOrg: (c, userId) =>
			enforce(c, [
				{ key: `org_create:user:${userId}`, max: maxPerHour },
				{ key: "org_create:global", max: globalMax },
			]),
	};
}
