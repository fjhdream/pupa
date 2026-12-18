import type { Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import {
	type ApiError,
	type ApiErrorCode,
	staleAcceptanceMessage,
	staleEditionMessage,
} from "../../packages/contract/src/errors.ts";
import type { AnyRoute } from "../../packages/contract/src/route.ts";
import {
	fenceReasonHeader,
	requestIdHeader,
	traceIdHeader,
} from "../../packages/contract/src/version.ts";
import { currentTraceContext } from "../runtime/diagnostics/index.ts";
import type { Logger } from "../runtime/log.ts";
import type { Rejection } from "./modules/rooms/index.ts";

export const fail = (
	c: Context,
	status: ContentfulStatusCode,
	code: ApiErrorCode,
	message: string,
) => {
	const trace = currentTraceContext(c.req.raw);
	if (trace !== undefined) {
		c.header(traceIdHeader, trace.traceId);
		c.header(requestIdHeader, trace.requestId);
	}
	return c.json(
		{
			error: {
				code,
				message,
				...(trace === undefined
					? {}
					: { traceId: trace.traceId, requestId: trace.requestId }),
			},
		} satisfies ApiError,
		status,
	);
};

export const notFound = (c: Context) =>
	fail(c, 404, "not_found", `Nothing is at ${c.req.method} ${c.req.path}.`);

export const fenced = (
	c: Context,
	status: 404 | 409,
	reason: string,
): Response => {
	c.header(fenceReasonHeader, reason);
	return status === 409 ? c.body(null, 409) : notFound(c);
};

export const unauthenticated = (c: Context) =>
	fail(c, 401, "unauthenticated", "Sign in first.");

export type Prepared<T> =
	| { ok: true; value: T }
	| { ok: false; response: Response };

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
): Promise<Prepared<T>> => {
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

export type Gate<Args extends unknown[]> = (
	handler: (c: Context, ...args: Args) => Response | Promise<Response>,
) => (c: Context) => Response | Promise<Response>;

export const gateAgainAfter = <Args extends unknown[], T>(
	gate: Gate<Args>,
	prepare: (c: Context, ...args: Args) => Promise<Prepared<T>>,
	write: (
		c: Context,
		prepared: T,
		...args: Args
	) => Response | Promise<Response>,
) =>
	gate(async (c, ...args) => {
		const prepared = await prepare(c, ...args);
		return prepared.ok
			? gate((c, ...args) => write(c, prepared.value, ...args))(c)
			: prepared.response;
	});

export const withBody = <Args extends unknown[], Body>(
	gate: Gate<Args>,
	schema: z.ZodType<Body>,
	write: (
		c: Context,
		body: Body,
		...args: Args
	) => Response | Promise<Response>,
) =>
	gateAgainAfter(gate, (c: Context, ..._: Args) => parseBody(c, schema), write);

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
		case "invalid_model":
			return fail(
				c,
				400,
				"invalid_request",
				"Choose a model available on this machine.",
			);
		case "program_not_ready":
			return fail(c, 409, "program_not_ready", rejection.hint);
		case "handle_taken":
			return fail(
				c,
				409,
				"handle_taken",
				`@${rejection.handle} is already a member of this delivery.`,
			);
		case "risk_unconfirmed":
			return fail(
				c,
				400,
				"invalid_request",
				"Confirm that everyone who can mention this agent, including people who join later, may use the loosened limits.",
			);
		case "thinking_mismatch":
			return fail(
				c,
				400,
				"invalid_request",
				"The thinking settings do not match this program and model.",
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
		case "guest_refused":
			return fail(
				c,
				403,
				"forbidden",
				"This person is not in the delivery's team. Invite them to the team first.",
			);
		case "org_role_only":
			return fail(
				c,
				403,
				"forbidden",
				`Your role in this team does not let you ${rejection.action}.`,
			);
		case "no_org":
			return fail(
				c,
				403,
				"forbidden",
				"Join a team before you start a delivery.",
			);
		case "signup_closed":
			return fail(
				c,
				403,
				"forbidden",
				"This server does not take sign-ups. Ask someone on it to invite you.",
			);
		case "account_exists":
			return fail(
				c,
				409,
				"email_taken",
				"An account with this email already exists. Sign in with it.",
			);
		case "already_in_org":
			return fail(
				c,
				409,
				"invite_not_usable",
				`${rejection.email} is already a member of this team.`,
			);
		case "org_invite_closed":
			return fail(
				c,
				410,
				"invite_not_usable",
				rejection.state === "accepted"
					? "This invite has already been used."
					: "This invite has expired. Ask the team's owner or an admin for a new one.",
			);
		case "mount_unavailable":
			return fail(
				c,
				409,
				"mount_unavailable",
				`Mount "${rejection.mountName}" is not available on that machine.`,
			);
		case "server_mount_forbidden":
			return fail(
				c,
				400,
				"invalid_request",
				"Server-hosted agents can only use Pupa remote-desk workspaces.",
			);
		case "sandbox_mount_forbidden":
			return fail(
				c,
				400,
				"invalid_request",
				"Agents in a cloud sandbox can only use Pupa remote-desk workspaces.",
			);
		case "sandboxes_unavailable":
			return fail(
				c,
				403,
				"forbidden",
				"This server cannot start cloud sandboxes until its administrator sets them up.",
			);
		case "artifact_not_found":
			return notFound(c);
		case "workspace_not_found":
			return notFound(c);
		case "stale_acceptance":
			return fail(c, 409, "stale_acceptance", staleAcceptanceMessage);
		case "stale_edition":
			return fail(c, 409, "stale_edition", staleEditionMessage);
		case "already_final":
			return fail(
				c,
				400,
				"invalid_request",
				"This delivery is already finalized.",
			);
		case "invalid_edition_artifacts":
			return fail(c, 400, "invalid_request", rejection.reason);
		case "acceptance_forbidden":
			return fail(
				c,
				403,
				"forbidden",
				rejection.policy === "human-only"
					? "Only human members can accept artifacts as final."
					: rejection.policy === "lead-agent"
						? "Only human members or the designated lead agent can accept artifacts as final."
						: "You are not allowed to accept this artifact.",
			);
		default: {
			const _exhaustive: never = rejection;
			return _exhaustive;
		}
	}
};

export type Frame = { id?: string; event?: string; data: string };

export type StreamControl = {
	push(frame: Frame): void;
	end(): void;
	abort(): void;
};

export type Feed = {
	replay: readonly Frame[];
	nextReplay?(): Promise<readonly Frame[]>;
	detach(): void | Promise<void>;
};

const maxFramesBehind = 2000;

export const createStreamSlots = <Holder extends string>({
	total,
	each,
}: {
	total: number;
	each: Record<Holder, number>;
}) => {
	const holders = Object.keys(each) as Holder[];
	const held = new Map<string, number>();
	let open = 0;
	return {
		open: () => open,
		take: (by: Record<Holder, string>): (() => void) | undefined => {
			const caps = holders.map((holder) => ({
				key: `${holder} ${by[holder]}`,
				max: each[holder],
			}));
			if (
				open >= total ||
				caps.some(({ key, max }) => (held.get(key) ?? 0) >= max)
			) {
				return undefined;
			}
			for (const { key } of caps) held.set(key, (held.get(key) ?? 0) + 1);
			open += 1;
			let given = false;
			return () => {
				if (given) return;
				given = true;
				open -= 1;
				for (const { key } of caps) {
					const left = (held.get(key) ?? 1) - 1;
					if (left > 0) held.set(key, left);
					else held.delete(key);
				}
			};
		},
	};
};

export type StreamAbortReason = "backpressure" | "heartbeat" | "closing";

export const streamFrames = async (
	c: Context,
	{
		closing,
		heartbeatMs,
		alive,
		release = () => {},
		onAbortReason,
		log,
	}: {
		closing: AbortSignal;
		heartbeatMs: number;
		alive: () => boolean | Promise<boolean>;
		release?: () => void;
		onAbortReason?: (reason: StreamAbortReason) => void;
		log?: Logger;
	},
	open: (control: StreamControl) => Feed | Promise<Feed>,
) => {
	let queue: Frame[] = [];
	let behind = 0;
	let ending = false;
	let aborted = closing.aborted;
	let abortReported = false;
	let wake = () => {};
	let abortStream: (() => void) | undefined;
	const reportAbort = (reason: StreamAbortReason) => {
		if (abortReported) return;
		abortReported = true;
		onAbortReason?.(reason);
		if (log !== undefined) {
			const level = reason === "backpressure" ? "warn" : "info";
			log[level]("stream.aborted", { reason, behind });
		}
	};
	const abort = () => {
		aborted = true;
		abortStream?.();
		wake();
	};
	const abortWith = (reason: StreamAbortReason) => {
		reportAbort(reason);
		abort();
	};
	const onClosingAbort = () => abortWith("closing");
	closing.addEventListener("abort", onClosingAbort, { once: true });
	let feed: Feed;
	try {
		feed = await open({
			push: (frame) => {
				queue.push(frame);
				behind += 1;
				if (behind > maxFramesBehind) abortWith("backpressure");
				else wake();
			},
			end: () => {
				ending = true;
				wake();
			},
			abort,
		});
	} catch (error) {
		closing.removeEventListener("abort", onClosingAbort);
		release();
		throw error;
	}
	return streamSSE(c, async (stream) => {
		abortStream = () => stream.abort();
		stream.onAbort(() => wake());
		if (aborted || closing.aborted) {
			if (closing.aborted) reportAbort("closing");
			stream.abort();
		}
		const heartbeat = stream.aborted
			? undefined
			: setInterval(() => {
					void Promise.resolve()
						.then(alive)
						.then((beating) => {
							if (beating) void stream.write(": heartbeat\n\n");
							else abortWith("heartbeat");
						})
						.catch(() => abortWith("heartbeat"));
				}, heartbeatMs);
		try {
			while (!stream.aborted && feed.replay.length > 0) {
				// Group single-line history records without changing SSE event boundaries.
				let chunk = "";
				for (const frame of feed.replay) {
					if (stream.aborted) break;
					const { data, id, event } = frame;
					const simple =
						!event &&
						id !== undefined &&
						!/[\r\n]/.test(id) &&
						!/[\r\n]/.test(data);
					if (chunk && (!simple || chunk.length + data.length > 32_768)) {
						await stream.write(chunk);
						chunk = "";
						if (stream.aborted) break;
					}
					if (simple) chunk += `data: ${data}\nid: ${id}\n\n`;
					else await stream.writeSSE(frame);
				}
				if (chunk && !stream.aborted) await stream.write(chunk);
				feed.replay = [];
				if (stream.aborted || !feed.nextReplay) break;
				feed.replay = await feed.nextReplay();
			}
			while (!stream.aborted && !closing.aborted) {
				if (queue.length === 0) {
					if (ending) break;
					await new Promise<void>((resolve) => {
						wake = resolve;
					});
					continue;
				}
				const batch = queue;
				queue = [];
				for (const frame of batch) {
					if (stream.aborted) break;
					await stream.writeSSE(frame);
					behind -= 1;
				}
			}
		} finally {
			clearInterval(heartbeat);
			closing.removeEventListener("abort", onClosingAbort);
			release();
			await feed.detach();
		}
	});
};

// Registers a route from the contract's route table, so the server never
// writes a path or a method of its own.
export const mount = (
	app: Hono,
	route: AnyRoute,
	handler: (c: Context) => Response | Promise<Response>,
) => {
	app.on(route.method, route.pattern, handler);
};
