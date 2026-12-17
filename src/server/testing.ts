import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
	type Http2Bindings,
	type HttpBindings,
	serve,
} from "@hono/node-server";
import type { Hono } from "hono";
import { z } from "zod";
import {
	ApiError,
	type ApiErrorCode,
} from "../../packages/contract/src/errors.ts";
import {
	type RunOutcome,
	TimelineEvent,
} from "../../packages/contract/src/events.ts";
import {
	type DeliveryId,
	MachineConnectionId,
	type MemberId,
	type OrgId,
	type RunId,
} from "../../packages/contract/src/ids.ts";
import {
	type MachineToken,
	machineConnectionHeader,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import {
	contractHeader,
	contractVersion,
} from "../../packages/contract/src/version.ts";
import {
	type AddAgentRequest,
	AddAgentResponse,
	type CreateDeliveryRequest,
	CreatedInvite,
	CreatedMachine,
	Delivery,
	type InviteToken,
	PostMessageResponse,
	paths,
	SignedIn,
	SignedUp,
	SignedUpWithInvite,
	type User,
} from "../../packages/contract/src/web-api.ts";
import { createLogger } from "../runtime/log.ts";
import type { AgentRunner } from "../runtime/runner.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import { type AppOptions, createApp, type Limits } from "./app.ts";
import type { ServerMode } from "./mode.ts";
import { createPasswords, type Passwords } from "./modules/accounts/index.ts";
import { createTestDatabase } from "./test-postgres.ts";

const tempDirs: string[] = [];
after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

export const tempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-test-"));
	tempDirs.push(dir);
	return dir;
};

export const quietLog = createLogger(() => {});

const LogEntry = z.looseObject({ level: z.string(), event: z.string() });
export type LogEntry = z.infer<typeof LogEntry>;

// The test server's database is the test database unless the test names one.
export type TestMode = Omit<ServerMode, "databaseUrl">;

const onThisComputer: TestMode = {
	host: "127.0.0.1",
	publicUrl: undefined,
};

export const startPupa = async ({
	runner = createScriptedRunner(),
	dataDir = tempDir(),
	databaseUrl,
	mode = onThisComputer,
	limits,
	passwords,
	contract,
	web,
	deliveryInvitesAdmitGuests,
	deliveryInviteSignupJoinsOrg,
	sharedStore,
}: {
	runner?: AgentRunner;
	dataDir?: string;
	databaseUrl?: string | Promise<string>;
	mode?: TestMode;
	limits?: Partial<Limits>;
	passwords?: Passwords;
	contract?: AppOptions["contract"];
	web?: AppOptions["web"];
	deliveryInvitesAdmitGuests?: boolean;
	deliveryInviteSignupJoinsOrg?: boolean;
	sharedStore?: AppOptions["sharedStore"];
} = {}) => {
	const logged: LogEntry[] = [];
	const url =
		sharedStore !== undefined
			? ""
			: await (databaseUrl ?? createTestDatabase());
	const pupa = await createApp({
		dataDir,
		runners: { "claude-code": runner },
		mode: { ...mode, databaseUrl: url },
		limits,
		passwords,
		contract,
		web,
		deliveryInvitesAdmitGuests,
		deliveryInviteSignupJoinsOrg,
		sharedStore,
		log: createLogger((line) => logged.push(LogEntry.parse(JSON.parse(line)))),
	});
	return { ...pupa, logged, databaseUrl: url };
};

type Hold = { reached: Promise<void>; release(): void };

export const pausablePasswords = () => {
	const real = createPasswords({ concurrency: 4, queue: 64 });
	const armed: Record<keyof Passwords, Array<() => Promise<void>>> = {
		hash: [],
		verify: [],
	};
	const pausing =
		<Args extends unknown[], Result>(
			call: keyof Passwords,
			work: (...args: Args) => Promise<Result>,
		) =>
		async (...args: Args): Promise<Result> => {
			const pause = armed[call].shift();
			const result = await work(...args);
			await pause?.();
			return result;
		};
	const passwords: Passwords = {
		hash: pausing("hash", real.hash),
		verify: pausing("verify", real.verify),
	};
	return {
		passwords,
		holdNext: (call: keyof Passwords): Hold => {
			const reached = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			armed[call].push(() => {
				reached.resolve();
				return released.promise;
			});
			return { reached: reached.promise, release: () => released.resolve() };
		},
	};
};

export const setupCodesIn = (logged: readonly LogEntry[]) =>
	logged.flatMap((entry) =>
		entry.event === "server.setup_code" ? [z.string().parse(entry.code)] : [],
	);

export const json = async (response: Response): Promise<unknown> =>
	response.json();

export const expectError = async (
	response: Response,
	status: number,
	code: ApiErrorCode,
) => {
	assert.equal(response.status, status);
	assert.equal(ApiError.parse(await json(response)).error.code, code);
};

type Headers = Record<string, string>;

export type Client = {
	readonly cookie: string | undefined;
	get(path: string, headers?: Headers): Promise<Response>;
	post(path: string, body?: unknown, headers?: Headers): Promise<Response>;
	delete(path: string): Promise<Response>;
};

const clientWith = (
	send: (path: string, init: RequestInit) => Response | Promise<Response>,
	cookie: string | undefined,
): Client => {
	// A test client is a page of this checkout, so it names today's version.
	const withCookie = (headers: Headers): Headers => ({
		[contractHeader]: String(contractVersion.web),
		...(cookie === undefined ? {} : { cookie }),
		...headers,
	});
	return {
		cookie,
		get: async (path, headers = {}) =>
			send(path, { headers: withCookie(headers) }),
		post: async (path, body = {}, headers = {}) =>
			send(path, {
				method: "POST",
				headers: withCookie({ "content-type": "application/json", ...headers }),
				body: JSON.stringify(body),
			}),
		delete: async (path) =>
			send(path, {
				method: "DELETE",
				headers: withCookie({ "content-type": "application/json" }),
			}),
	};
};

export const clientFor = (app: Hono, cookie?: string): Client =>
	clientWith((path, init) => app.request(path, init), cookie);

// The same client over HTTP, for a server that listens.
export const clientAt = (url: string, cookie?: string): Client =>
	clientWith((path, init) => fetch(new URL(path, url), init), cookie);

export const sessionCookieOf = (response: Response) => {
	const pair = response.headers.get("set-cookie")?.split(";")[0] ?? "";
	assert.match(pair, /^pupa_session=pss_/);
	return pair;
};

export type Person = { client: Client; user: User; password: string };

export const password = "correct horse battery";

export const setUpAdmin = async (
	app: Hono,
	{
		email = "ana@example.com",
		displayName = "Ana Lima",
		code,
	}: { email?: string; displayName?: string; code?: string } = {},
): Promise<Person> => {
	const response = await clientFor(app).post(paths.setup, {
		email,
		displayName,
		password,
		code,
	});
	assert.equal(response.status, 201);
	const cookie = sessionCookieOf(response);
	const { user } = SignedIn.parse(await json(response));
	return { client: clientFor(app, cookie), user, password };
};

export async function signUpOwner(
	app: Hono,
	{
		email = "ana@example.com",
		displayName = "Ana Lima",
		orgName = "Acme",
	}: { email?: string; displayName?: string; orgName?: string } = {},
): Promise<Person & { orgId: OrgId }> {
	const response = await clientFor(app).post(paths.signup, {
		email,
		displayName,
		password,
		orgName,
	});
	assert.equal(response.status, 201);
	const cookie = sessionCookieOf(response);
	const { user, orgId } = SignedUp.parse(await json(response));
	return { client: clientFor(app, cookie), user, password, orgId };
}

export const createDelivery = async (
	client: Client,
	request: Partial<CreateDeliveryRequest> = {},
) => {
	const response = await client.post(paths.deliveries, {
		title: "Ship the beta",
		...request,
	});
	assert.equal(response.status, 201);
	return Delivery.parse(await json(response));
};

export const invite = async (
	client: Client,
	deliveryId: DeliveryId,
	email: string,
) => {
	const response = await client.post(paths.invites(deliveryId), { email });
	assert.equal(response.status, 201);
	return CreatedInvite.parse(await json(response));
};

export const signUp = async (
	app: Hono,
	token: InviteToken,
	displayName: string,
): Promise<Person & { deliveryId: DeliveryId }> => {
	const response = await clientFor(app).post(paths.signupWithInvite(token), {
		displayName,
		password,
	});
	assert.equal(response.status, 201);
	const cookie = sessionCookieOf(response);
	const { user, deliveryId } = SignedUpWithInvite.parse(await json(response));
	return { client: clientFor(app, cookie), user, password, deliveryId };
};

export const inviteToJoin = async (
	app: Hono,
	owner: Client,
	deliveryId: DeliveryId,
	{ email, displayName }: { email: string; displayName: string },
): Promise<Person> => {
	const { token } = await invite(owner, deliveryId, email);
	return signUp(app, token, displayName);
};

export const createMachine = async (client: Client, name = "laptop") => {
	const response = await client.post(paths.machines, { name });
	assert.equal(response.status, 201);
	return CreatedMachine.parse(await json(response));
};

export const connectionIdOf = (response: Response) => {
	const parsed = MachineConnectionId.safeParse(
		response.headers.get(machineConnectionHeader),
	);
	assert.equal(parsed.success, true);
	if (!parsed.success) throw new Error("missing connection id");
	return parsed.data;
};

export const reportReadyPrograms = async (
	app: Hono,
	token: MachineToken,
	connectionId: MachineConnectionId,
	contract: string = contractVersion.machine,
) => {
	await eventually(async () => {
		const response = await app.request(machinePaths.programs, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				...(contract === "" ? {} : { [contractHeader]: contract }),
			},
			body: JSON.stringify({ connectionId, programs: readyReport() }),
		});
		await response.body?.cancel();
		return response.status === 204;
	}, "the machine reports its programs");
};

export const openReadyMachine = async (
	app: Hono,
	token: MachineToken,
	options?: { contract?: string },
) => {
	const contract = options?.contract ?? contractVersion.machine;
	const response = await app.request(machinePaths.jobs, {
		headers: {
			authorization: `Bearer ${token}`,
			...(contract === "" ? {} : { [contractHeader]: contract }),
		},
	});
	assert.equal(response.status, 200);
	assert.ok(response.body);
	const reader = response.body.getReader();
	const reading = (async () => {
		try {
			while (!(await reader.read()).done) {
				// Keep the stream open so the machine stays connected.
			}
		} catch {
			// Closing the reader ends the stream.
		}
	})();
	await reportReadyPrograms(app, token, connectionIdOf(response), contract);
	return async () => {
		await reader.cancel().catch(() => {});
		await reading;
	};
};

export const addAgent = async (
	client: Client,
	deliveryId: DeliveryId,
	handle: string,
	host: AddAgentRequest["host"] = { kind: "server" },
	extra: {
		runner?: AddAgentRequest["runner"];
		model?: AddAgentRequest["model"];
		displayName?: string;
	} = {},
): Promise<MemberId> => {
	const response = await client.post(paths.agents(deliveryId), {
		handle,
		displayName: extra.displayName ?? handle,
		model: extra.model ?? "claude-haiku-5-5",
		host,
		...(extra.runner === undefined ? {} : { runner: extra.runner }),
	});
	assert.equal(response.status, 201);
	return AddAgentResponse.parse(await json(response)).memberId;
};

export const say = async (
	client: Client,
	deliveryId: DeliveryId,
	body: string,
) => {
	const response = await client.post(paths.messages(deliveryId), { body });
	assert.equal(response.status, 201);
	return PostMessageResponse.parse(await json(response)).messageId;
};

export const cancel = async (
	client: Client,
	deliveryId: DeliveryId,
	runId: RunId,
) => {
	const response = await client.post(paths.cancelRun(deliveryId, runId));
	assert.equal(response.status, 202);
};

export type Cursor = { after?: number; lastEventId?: number };

export const openEvents = async (
	client: Client,
	deliveryId: DeliveryId,
	{ after, lastEventId }: Cursor = {},
) => {
	const query = after === undefined ? "" : `?after=${after}`;
	const response = await client.get(
		`${paths.events(deliveryId)}${query}`,
		lastEventId === undefined ? {} : { "last-event-id": String(lastEventId) },
	);
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("content-type"), "text/event-stream");
	return response;
};

export const collect = async (
	response: Response,
	until: (events: TimelineEvent[]) => boolean,
) => {
	assert.ok(response.body);
	const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
	const events: TimelineEvent[] = [];
	let buffer = "";
	try {
		while (!until(events)) {
			const chunk = await reader.read();
			assert.equal(chunk.done, false, "the event stream ended early");
			const frames = `${buffer}${chunk.value}`.split("\n\n");
			buffer = frames.pop() ?? "";
			for (const frame of frames) {
				const lines = frame.split("\n");
				const data = lines.find((line) => line.startsWith("data: "));
				if (data === undefined) continue;
				const event = TimelineEvent.parse(JSON.parse(data.slice(6)));
				assert.ok(lines.includes(`id: ${event.seq}`));
				events.push(event);
			}
		}
	} finally {
		await reader.cancel();
	}
	return events;
};

export const readUntilClosed = async (response: Response, timeoutMs = 2000) => {
	assert.ok(response.body);
	const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
	let stayedOpen = false;
	const timer = setTimeout(() => {
		stayedOpen = true;
		void reader.cancel();
	}, timeoutMs);
	let text = "";
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			text += chunk.value;
		}
	} finally {
		clearTimeout(timer);
	}
	assert.equal(stayedOpen, false, "the server kept the stream open");
	return text.split("\n\n").flatMap((frame) =>
		frame
			.split("\n")
			.filter((line) => line.startsWith("data: "))
			.map((line) => TimelineEvent.parse(JSON.parse(line.slice(6)))),
	);
};

export const readEvents = async (
	client: Client,
	deliveryId: DeliveryId,
	until: (events: TimelineEvent[]) => boolean,
	cursor: Cursor = {},
) => collect(await openEvents(client, deliveryId, cursor), until);

export const finishedRuns = (count: number) => (events: TimelineEvent[]) =>
	events.filter((event) => event.kind === "run.finished").length >= count;

export const startedRuns = (count: number) => (events: TimelineEvent[]) =>
	events.filter((event) => event.kind === "run.started").length >= count;

export const hasMessage = (id: string) => (events: TimelineEvent[]) =>
	events.some(
		(event) => event.kind === "message.posted" && event.message.id === id,
	);

export const queuedRunIds = (events: TimelineEvent[]) =>
	events.flatMap((event) =>
		event.kind === "run.queued" ? [event.run.id] : [],
	);

export const seqOf = (
	events: TimelineEvent[],
	kind: "run.started" | "run.finished",
	runId: RunId | undefined,
) =>
	events.find((event) => event.kind === kind && event.runId === runId)?.seq ??
	Number.POSITIVE_INFINITY;

export const outcomeOf = (
	events: TimelineEvent[],
	runId: RunId | undefined,
): RunOutcome | undefined => {
	const finished = events.find(
		(event) => event.kind === "run.finished" && event.runId === runId,
	);
	return finished?.kind === "run.finished" ? finished.outcome : undefined;
};

export const eventually = async (
	check: () => boolean | Promise<boolean>,
	what: string,
) => {
	const deadline = Date.now() + 5000;
	while (!(await check())) {
		assert.ok(Date.now() < deadline, `timed out waiting until ${what}`);
		await sleep(10);
	}
};

export const listen = (
	app: Hono,
	intercept: (
		request: Request,
		env: HttpBindings | Http2Bindings,
	) => Response | undefined | Promise<Response | undefined> = () => undefined,
	port = 0,
) =>
	new Promise<{ url: string; close(): void; dropConnections(): void }>(
		(resolve) => {
			const server = serve(
				{
					fetch: async (request, env) =>
						(await intercept(request, env)) ?? app.fetch(request, env),
					hostname: "127.0.0.1",
					port,
				},
				(info) =>
					resolve({
						url: `http://127.0.0.1:${info.port}`,
						dropConnections: () => {
							if ("closeAllConnections" in server) server.closeAllConnections();
						},
						close: () => {
							server.close();
							if ("closeAllConnections" in server) server.closeAllConnections();
						},
					}),
			);
		},
	);
