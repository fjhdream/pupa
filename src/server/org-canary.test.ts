import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Hono } from "hono";
import { z } from "zod";
import {
	type ArtifactId,
	type DeliveryId,
	type ImageId,
	type MachineId,
	newId,
	type OrgId,
	type RunId,
	type UserId,
	type WorkspaceId,
} from "../../packages/contract/src/ids.ts";
import { imageNameHeader } from "../../packages/contract/src/images.ts";
import {
	type MachineToken,
	machineApi,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import type { OrgRole } from "../../packages/contract/src/orgs.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import {
	type AnyRoute,
	fillPattern,
	type ParamsOf,
} from "../../packages/contract/src/route.ts";
import {
	contractHeader,
	contractVersion,
} from "../../packages/contract/src/version.ts";
import {
	CreatedOrgInvite,
	Delivery,
	InviteToken,
	paths,
	Session,
	SignedUp,
	UploadedArtifact,
	UploadedImage,
	User,
	webApi,
} from "../../packages/contract/src/web-api.ts";
import {
	artifactNameHeader,
	Sha256,
} from "../../packages/contract/src/workspaces.ts";
import type { AgentRunner } from "../runtime/runner.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import { hashToken, newToken } from "./modules/accounts/auth.ts";
import type { Store } from "./store.ts";
import { openPostgresStore } from "./store-postgres.ts";
import { openSqliteStore } from "./store-sqlite.ts";
import {
	addAgent,
	clientFor,
	createDelivery,
	createMachine,
	invite,
	json,
	openReadyMachine,
	password,
	queuedRunIds,
	readEvents,
	say,
	sessionCookieOf,
	setUpAdmin,
	startPupa,
	type TestMode,
	tempDir,
} from "./testing.ts";

const markerKinds = [
	"orgName",
	"deliveryTitle",
	"deliveryBrief",
	"humanMessage",
	"agentReply",
	"agentStep",
	"agreement",
	"accountName",
	"agentName",
	"orgInviteEmail",
	"deliveryInviteEmail",
	"machineName",
	"imageName",
	"imageBytes",
	"artifactName",
	"artifactBytes",
	"workspaceBlob",
	"freshEvent",
] as const;
type MarkerKind = (typeof markerKinds)[number];
type Marker = { kind: MarkerKind; value: string };

const unique = () => randomBytes(6).toString("hex");

const ink = `ink${unique()}`;

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

const signupOpen: TestMode = {
	kind: "shared",
	host: "127.0.0.1",
	publicUrl: undefined,
	orgSignup: true,
};

const streamWindowMs = 500;

type StandingName =
	| "A owner"
	| "A admin"
	| "A member"
	| "guest of A"
	| "platform admin"
	| "B owner";

type Standing = {
	name: StandingName;
	cookie: string;
	user: User;
	deliveryId: DeliveryId;
	machineToken: MachineToken;
	inviteTokens: InviteToken[];
};

type Target = {
	orgId: OrgId;
	deliveryId: DeliveryId;
	memberId: UserId;
	machineId: MachineId;
	imageId: ImageId;
	artifactId: ArtifactId;
	workspaceId: WorkspaceId;
	blobSha: Sha256;
	runIds: RunId[];
};

const allowed: Partial<
	Record<StandingName, Partial<Record<string, readonly MarkerKind[]>>>
> = {
	"platform admin": { users: ["accountName"] },
};

type Sweep = {
	me: Standing;
	b: Target;
	connectionId: string;
	inviteTokens: InviteToken[];
	machineTokens: MachineToken[];
};

type Raw = { bytes: Uint8Array; headers: Record<string, string> };

type ParamsField<R extends AnyRoute> =
	Record<never, never> extends ParamsOf<R>
		? { params?: ParamsOf<R> }
		: { params: ParamsOf<R> };

type BodyField<R extends AnyRoute> = R["body"] extends z.ZodType
	? { body: z.input<R["body"]> }
	: { body?: undefined };

type WebShot<R extends AnyRoute> = ParamsField<R> &
	BodyField<R> & { freshSession?: true; raw?: Raw };

type MachineShot<R extends AnyRoute> = ParamsField<R> &
	BodyField<R> & { token: MachineToken; raw?: Raw };

type WebName = keyof typeof webApi;
type MachineName = keyof typeof machineApi;

const bothDeliveries = (s: Sweep) => [s.b.deliveryId, s.me.deliveryId];

const eachRun = (s: Sweep) =>
	bothDeliveries(s).flatMap((id) => s.b.runIds.map((runId) => ({ id, runId })));

const eachImage = (s: Sweep) =>
	bothDeliveries(s).map((id) => ({ params: { id, imageId: s.b.imageId } }));

const pngUpload = (): Raw => ({
	bytes: png,
	headers: {
		"content-type": "image/png",
		[imageNameHeader]: encodeURIComponent(`${ink}.png`),
	},
});

const inkBytes = Buffer.from(ink, "utf8");
const inkSha = Sha256.parse(createHash("sha256").update(ink).digest("hex"));

const artifactUpload = (): Raw => ({
	bytes: inkBytes,
	headers: {
		"content-type": "text/plain",
		[artifactNameHeader]: encodeURIComponent(`${ink}.txt`),
	},
});

const eachArtifact = (s: Sweep) =>
	bothDeliveries(s).map((id) => ({
		params: { id, artifactId: s.b.artifactId },
	}));
const eachWorkspace = (s: Sweep) =>
	bothDeliveries(s).map((id) => ({
		params: { id, workspaceId: s.b.workspaceId },
	}));

const webRecipes: {
	[K in WebName]: (s: Sweep) => WebShot<(typeof webApi)[K]>[];
} = {
	session: () => [{}],
	setup: () => [
		{ body: { email: "late@example.com", displayName: ink, password } },
	],
	login: (s) => [
		{ freshSession: true, body: { email: s.me.user.email, password } },
	],
	logout: () => [{ freshSession: true }],
	changePassword: () => [{ body: { current: password, next: password } }],
	users: () => [{}],
	resetPassword: (s) => [{ params: { id: s.b.memberId } }],
	revokeMachinesOf: (s) => [{ params: { id: s.b.memberId } }],
	deliveries: () => [{}],
	createDelivery: () => [{ body: { title: ink } }],
	events: (s) => bothDeliveries(s).map((id) => ({ params: { id } })),
	messagePage: (s) => bothDeliveries(s).map((id) => ({ params: { id } })),
	stepPage: (s) => bothDeliveries(s).map((id) => ({ params: { id } })),
	addAgent: (s) => [
		{
			params: { id: s.b.deliveryId },
			body: {
				handle: "intruder",
				displayName: ink,
				model: "claude-haiku-5-5",
				host: { kind: "server" },
			},
		},
		{
			params: { id: s.me.deliveryId },
			body: {
				handle: "borrowed",
				displayName: ink,
				model: "claude-haiku-5-5",
				host: {
					kind: "machine",
					machineId: s.b.machineId,
					acceptsRoomCommands: true,
				},
			},
		},
	],
	agentReadiness: (s) => [{ params: { id: s.b.deliveryId } }],
	postMessage: (s) => [
		{ params: { id: s.b.deliveryId }, body: { body: ink } },
		{
			params: { id: s.me.deliveryId },
			body: { body: ink, images: [s.b.imageId] },
		},
	],
	uploadImage: (s) => [{ params: { id: s.b.deliveryId }, raw: pngUpload() }],
	createImageUpload: (s) => [
		{
			params: { id: s.b.deliveryId },
			body: { name: `${ink}.png`, mediaType: "image/png", bytes: png.length },
		},
	],
	completeImageUpload: eachImage,
	image: eachImage,
	deleteImage: eachImage,
	promoteImage: (s) => eachImage(s).map((shot) => ({ ...shot, body: {} })),
	uploadArtifact: (s) => [
		{ params: { id: s.b.deliveryId }, raw: artifactUpload() },
	],
	downloadArtifact: eachArtifact,
	acceptArtifact: (s) =>
		eachArtifact(s).map(({ params }) => ({ params, body: { note: ink } })),
	updateWorkspacePolicy: (s) =>
		eachWorkspace(s).map((shot) => ({ ...shot, body: { syncMode: "auto" } })),
	syncWorkspace: (s) =>
		eachWorkspace(s).map((shot) => ({ ...shot, body: { direction: "pull" } })),
	patchContext: (s) => [
		{
			params: { id: s.b.deliveryId },
			body: {
				patches: [{ op: "set", field: "goal", value: ink }],
				base: { goal: "" },
			},
		},
	],
	createInvite: (s) => [
		{ params: { id: s.b.deliveryId }, body: { email: s.me.user.email } },
	],
	cancelRun: (s) => eachRun(s).map((params) => ({ params })),
	retryRun: (s) => eachRun(s).map((params) => ({ params })),
	reconnectMachine: (s) => [{ params: { id: s.b.machineId } }],
	invite: (s) => s.inviteTokens.map((token) => ({ params: { token } })),
	signupWithInvite: (s) =>
		s.inviteTokens.map((token) => ({
			freshSession: true,
			params: { token },
			body: { displayName: ink, password },
		})),
	acceptInvite: (s) => s.inviteTokens.map((token) => ({ params: { token } })),
	machines: () => [{}],
	createMachine: () => [{ body: { name: ink } }],
	revokeMachine: (s) => [{ params: { id: s.b.machineId } }],
	updateMachineTailscaleBinding: (s) => [
		{ params: { id: s.b.machineId }, body: { mode: "off" as const } },
	],
	desktopReconnect: () => [{}],
	reconnectDesktop: () => [{}],
	orgs: () => [{}],
	createOrg: () => [{ body: { name: ink } }],
	orgDeliveries: (s) => [{ params: { orgId: s.b.orgId } }],
	createOrgDelivery: (s) => [
		{ params: { orgId: s.b.orgId }, body: { title: ink } },
	],
	orgMembers: (s) => [{ params: { orgId: s.b.orgId } }],
	createOrgInvite: (s) => [
		{
			params: { orgId: s.b.orgId },
			body: { email: s.me.user.email, role: "member" },
		},
	],
	setOrgCapability: (s) => [
		{
			params: { orgId: s.b.orgId },
			body: { capability: "server_agents", granted: true },
		},
	],
	orgInvite: (s) => s.inviteTokens.map((token) => ({ params: { token } })),
	signupWithOrgInvite: (s) =>
		s.inviteTokens.map((token) => ({
			freshSession: true,
			params: { token },
			body: { displayName: ink, password },
		})),
	acceptOrgInvite: (s) =>
		s.inviteTokens.map((token) => ({ params: { token } })),
	signup: () => [
		{
			freshSession: true,
			body: {
				email: `${unique()}@example.com`,
				displayName: ink,
				password,
				orgName: ink,
			},
		},
	],
};

const machineRecipes: {
	[K in MachineName]: (s: Sweep) => MachineShot<(typeof machineApi)[K]>[];
} = {
	jobs: (s) => s.machineTokens.map((token) => ({ token })),
	heartbeat: (s) =>
		s.machineTokens.map((token) => ({
			token,
			body: {
				connectionId: s.connectionId,
				register: true,
				runs: s.b.runIds.map((runId) => ({
					runId,
					epoch: 1,
					phase: "alive" as const,
				})),
			},
		})),
	pull: (s) =>
		s.machineTokens.map((token) => ({
			token,
			body: { connectionId: s.connectionId, freeSlots: 4, waitMs: 0 },
		})),
	programs: (s) =>
		s.machineTokens.map((token) => ({
			token,
			body: { connectionId: s.connectionId, programs: readyReport() },
		})),
	held: (s) =>
		s.machineTokens.map((token) => ({
			token,
			body: {
				connectionId: s.connectionId,
				runs: s.b.runIds.map((runId) => ({ runId, phase: "alive" as const })),
			},
		})),
	hurry: (s) => s.machineTokens.map((token) => ({ token, body: {} })),
	steps: (s) =>
		s.machineTokens.flatMap((token) =>
			s.b.runIds.map((runId) => ({
				token,
				params: { runId },
				body: { batch: 0, steps: [{ kind: "note" as const, text: ink }] },
			})),
		),
	result: (s) =>
		s.machineTokens.flatMap((token) =>
			s.b.runIds.map((runId) => ({
				token,
				params: { runId },
				body: { kind: "replied" as const, reply: ink },
			})),
		),
	jobImage: (s) =>
		s.machineTokens.flatMap((token) =>
			s.b.runIds.map((runId) => ({
				token,
				params: { runId, imageId: s.b.imageId },
			})),
		),
	workspaceManifest: (s) =>
		s.machineTokens.map((token) => ({
			token,
			params: { workspaceId: s.b.workspaceId },
		})),
	commitWorkspaceManifest: (s) =>
		s.machineTokens.map((token) => ({
			token,
			params: { workspaceId: s.b.workspaceId },
			body: { expectedRevision: 999, files: [] },
		})),
	downloadWorkspaceBlob: (s) =>
		s.machineTokens.map((token) => ({
			token,
			params: { workspaceId: s.b.workspaceId, sha256: s.b.blobSha },
		})),
	uploadWorkspaceBlob: (s) =>
		s.machineTokens.map((token) => ({
			token,
			params: { workspaceId: s.b.workspaceId, sha256: inkSha },
			raw: {
				bytes: inkBytes,
				headers: { "content-type": "application/octet-stream" },
			},
		})),
	workspaceArtifacts: (s) =>
		s.machineTokens.map((token) => ({
			token,
			params: { workspaceId: s.b.workspaceId },
		})),
	downloadWorkspaceArtifact: (s) =>
		s.machineTokens.map((token) => ({
			token,
			params: { workspaceId: s.b.workspaceId, artifactId: s.b.artifactId },
		})),
	publishWorkspaceArtifact: (s) =>
		s.machineTokens.map((token) => ({
			token,
			params: { workspaceId: s.b.workspaceId },
			raw: artifactUpload(),
		})),
	completeWorkspaceSync: (s) =>
		s.machineTokens.map((token) => ({
			token,
			params: { syncId: newId.workspaceSync() },
			body: { ok: true as const },
		})),
};

const routeNames = [
	...Object.keys(webApi),
	...Object.keys(machineApi).map((name) => `machine.${name}`),
].sort();

type Seen = {
	route: string;
	call: string;
	status: number;
	text: string;
	fresh?: string;
};

const fire = (
	app: Hono,
	name: string,
	route: AnyRoute,
	shot: {
		params?: unknown;
		body?: unknown;
		raw?: Raw;
		cookie?: string;
		token?: MachineToken;
	},
	contract: string,
) => {
	if (route.body !== undefined && !route.body.safeParse(shot.body).success) {
		throw new Error(`The ${name} recipe sends a body that does not parse.`);
	}
	const path = fillPattern(route.pattern, shot.params ?? {});
	const sendsJson = route.method !== "GET" && shot.raw === undefined;
	const request = app.request(path, {
		method: route.method,
		headers: {
			[contractHeader]: contract,
			...(shot.cookie === undefined ? {} : { cookie: shot.cookie }),
			...(shot.token === undefined
				? {}
				: { authorization: `Bearer ${shot.token}` }),
			...(sendsJson ? { "content-type": "application/json" } : {}),
			...shot.raw?.headers,
		},
		...(route.method === "GET"
			? {}
			: { body: shot.raw?.bytes ?? JSON.stringify(shot.body ?? {}) }),
	});
	return { call: `${route.method} ${path}`, request };
};

const readAnswer = async (
	response: Response,
	freshEvent: () => Promise<string>,
): Promise<{ text: string; fresh?: string }> => {
	const head = [...response.headers]
		.map(([key, value]) => `${key}: ${value}`)
		.join("\n");
	if (response.headers.get("content-type") !== "text/event-stream") {
		const body = Buffer.from(await response.arrayBuffer()).toString("latin1");
		return { text: `${head}\n\n${body}` };
	}
	assert.ok(response.body);
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	const reading = (async () => {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) return;
			chunks.push(chunk.value);
		}
	})().catch(() => {});
	const fresh = await freshEvent();
	await sleep(streamWindowMs);
	await reader.cancel().catch(() => {});
	await reading;
	return {
		text: `${head}\n\n${Buffer.concat(chunks).toString("latin1")}`,
		fresh,
	};
};

const inviteTokenPattern = /inv_[A-Za-z0-9_-]{43}/g;

const signIn = async (app: Hono, user: User) => {
	const response = await clientFor(app).post(paths.login, {
		email: user.email,
		password,
	});
	assert.equal(response.status, 200);
	return sessionCookieOf(response);
};

const sessionUser = async (app: Hono, cookie: string) => {
	const session = Session.parse(
		await json(await clientFor(app, cookie).get(paths.session)),
	);
	return session.state === "signed-in" ? session.user.id : undefined;
};

const sweep = async (
	app: Hono,
	me: Standing,
	b: Target,
	freshEvent: () => Promise<string>,
): Promise<Seen[]> => {
	assert.equal(
		await sessionUser(app, me.cookie),
		me.user.id,
		`${me.name} is signed in before the sweep`,
	);
	const seen: Seen[] = [];
	const harvested = new Set<InviteToken>();
	const take = async (
		route: string,
		{ call, request }: ReturnType<typeof fire>,
	) => {
		const response = await request;
		const answer = await readAnswer(response, freshEvent);
		for (const token of answer.text.match(inviteTokenPattern) ?? []) {
			harvested.add(InviteToken.parse(token));
		}
		seen.push({ route, call, status: response.status, ...answer });
	};
	for (const _pass of [1, 2]) {
		const s: Sweep = {
			me,
			b,
			connectionId: newId.machineConnection(),
			inviteTokens: [newToken.invite(), ...me.inviteTokens, ...harvested],
			machineTokens: [newToken.machine(), me.machineToken],
		};
		for (const name of Object.keys(machineApi) as MachineName[]) {
			for (const shot of machineRecipes[name](s)) {
				const sent = fire(
					app,
					name,
					machineApi[name],
					shot,
					contractVersion.machine,
				);
				await take(`machine.${name}`, sent);
			}
		}
		for (const name of Object.keys(webApi) as WebName[]) {
			for (const shot of webRecipes[name](s)) {
				const cookie = shot.freshSession
					? await signIn(app, me.user)
					: me.cookie;
				const sent = fire(
					app,
					name,
					webApi[name],
					{ ...shot, cookie },
					contractVersion.web,
				);
				await take(name, sent);
			}
		}
	}
	assert.deepEqual(
		[...new Set(seen.map((answer) => answer.route))].sort(),
		routeNames,
		`${me.name} called every web and machine route`,
	);
	assert.equal(
		await sessionUser(app, me.cookie),
		me.user.id,
		`${me.name} is still signed in after the sweep`,
	);
	assert.ok(
		seen.some(
			(answer) => answer.route === "machine.hurry" && answer.status === 200,
		),
		`${me.name}'s own machine token was accepted`,
	);
	assert.deepEqual(
		seen
			.filter((answer) => answer.status >= 500)
			.map(({ call, status }) => ({ call, status })),
		[],
		`no route failed on the server for ${me.name}`,
	);
	return seen;
};

const sightingsIn = (seen: readonly Seen[], markers: readonly Marker[]) =>
	seen.flatMap((answer) =>
		markers
			.filter((marker) => answer.text.includes(marker.value))
			.map((marker) => ({
				route: answer.route,
				call: answer.call,
				status: answer.status,
				kind: marker.kind,
			})),
	);

type Person = { cookie: string; user: User };

const personFrom = async (response: Response): Promise<Person> => {
	assert.equal(response.status, 201);
	const cookie = sessionCookieOf(response);
	const { user } = z.object({ user: User }).parse(await json(response));
	return { cookie, user };
};

const signUpTeam = async (app: Hono, displayName: string, orgName: string) => {
	const response = await clientFor(app).post(paths.signup, {
		email: `${unique()}@example.com`,
		displayName,
		password,
		orgName,
	});
	const { orgId } = SignedUp.parse(await json(response.clone()));
	return { ...(await personFrom(response)), orgId };
};

const orgInviteFrom = async (
	app: Hono,
	owner: Person,
	orgId: OrgId,
	email: string,
	role: OrgRole = "member",
) => {
	const response = await clientFor(app, owner.cookie).post(
		paths.orgInvites(orgId),
		{ email, role },
	);
	assert.equal(response.status, 201);
	return CreatedOrgInvite.parse(await json(response)).token;
};

const joinOrg = async (
	app: Hono,
	owner: Person,
	orgId: OrgId,
	displayName: string,
	role: OrgRole,
) => {
	const token = await orgInviteFrom(
		app,
		owner,
		orgId,
		`${unique()}@example.com`,
		role,
	);
	return personFrom(
		await clientFor(app).post(paths.signupWithOrgInvite(token), {
			displayName,
			password,
		}),
	);
};

const seat = async (
	app: Hono,
	owner: Person,
	deliveryId: DeliveryId,
	person: Person,
) => {
	const { token } = await invite(
		clientFor(app, owner.cookie),
		deliveryId,
		person.user.email,
	);
	const response = await clientFor(app, person.cookie).post(
		paths.acceptInvite(token),
	);
	assert.equal(response.status, 200);
};

const ownInvites = async (
	app: Hono,
	owner: Person,
	orgId: OrgId,
	deliveryId: DeliveryId,
) => [
	await orgInviteFrom(app, owner, orgId, `${unique()}@example.com`),
	(
		await invite(
			clientFor(app, owner.cookie),
			deliveryId,
			`${unique()}@example.com`,
		)
	).token,
];

const machineOf = async (app: Hono, person: Person) =>
	(await createMachine(clientFor(app, person.cookie), "own box")).token;

const uploadPng = async (
	app: Hono,
	person: Person,
	deliveryId: DeliveryId,
	name: string,
	bytes: Uint8Array,
) => {
	const response = await app.request(paths.uploadImage(deliveryId), {
		method: "POST",
		headers: {
			cookie: person.cookie,
			[contractHeader]: contractVersion.web,
			"content-type": "image/png",
			[imageNameHeader]: encodeURIComponent(name),
		},
		body: bytes,
	});
	assert.equal(response.status, 201);
	return UploadedImage.parse(await json(response)).image.id;
};

const drivers: ReadonlyArray<{
	name: string;
	start(runner: AgentRunner): Promise<{
		pupa: Awaited<ReturnType<typeof startPupa>>;
		store: Store;
		close(): Promise<void>;
	}>;
}> = [
	{
		name: "PostgreSQL",
		start: async (runner) => {
			const pupa = await startPupa({ mode: signupOpen, runner });
			const store = await openPostgresStore(pupa.databaseUrl);
			return {
				pupa,
				store,
				close: async () => {
					await store.close();
					await pupa.close();
				},
			};
		},
	},
	{
		name: "SQLite",
		start: async (runner) => {
			const store = await openSqliteStore(join(tempDir(), "pupa.sqlite"));
			const pupa = await startPupa({
				mode: signupOpen,
				runner,
				sharedStore: store,
			});
			return { pupa, store, close: () => pupa.close() };
		},
	},
];

describe("organization isolation", { concurrency: 2 }, () => {
	for (const driver of drivers) {
		test(`no standing in org A sees org B's data through any route (${driver.name})`, {
			timeout: 600_000,
		}, async (t) => {
			const markers: Marker[] = [];
			const plant = (kind: MarkerKind) => {
				const value = `cnry${unique()}`;
				markers.push({ kind, value });
				return value;
			};
			const runner = createScriptedRunner({
				steps: [{ kind: "note", text: plant("agentStep") }],
				reply: plant("agentReply"),
			});
			const { pupa, store, close } = await driver.start(runner);
			const closers: Array<() => Promise<void>> = [close];
			t.after(async () => {
				for (const closing of closers.reverse()) await closing();
			});
			const { app } = pupa;

			const root = await setUpAdmin(app, {
				email: "root@example.com",
				displayName: "Root",
			});
			const bOwner = await signUpTeam(
				app,
				plant("accountName"),
				plant("orgName"),
			);
			const bClient = clientFor(app, bOwner.cookie);
			assert.equal(
				(
					await root.client.post(paths.orgCapabilities(bOwner.orgId), {
						capability: "server_agents",
						granted: true,
					})
				).status,
				200,
			);
			await joinOrg(app, bOwner, bOwner.orgId, plant("accountName"), "admin");
			const bMember = await joinOrg(
				app,
				bOwner,
				bOwner.orgId,
				plant("accountName"),
				"member",
			);
			const created = await bClient.post(paths.orgDeliveries(bOwner.orgId), {
				title: plant("deliveryTitle"),
				brief: plant("deliveryBrief"),
			});
			assert.equal(created.status, 201);
			const bDelivery = Delivery.parse(await json(created)).id;
			const bMachine = await createMachine(bClient, plant("machineName"));
			closers.push(await openReadyMachine(app, bMachine.token));
			await addAgent(
				bClient,
				bDelivery,
				"bserver",
				{ kind: "server" },
				{
					displayName: plant("agentName"),
				},
			);
			const bMachineAgentId = await addAgent(
				bClient,
				bDelivery,
				"bmachine",
				{
					kind: "machine",
					machineId: bMachine.machine.id,
					acceptsRoomCommands: true,
				},
				{ displayName: plant("agentName") },
			);
			const bWorkspace = await store.workspaceByMember(
				bDelivery,
				bMachineAgentId,
			);
			assert.ok(bWorkspace);
			const bBlobBytes = Buffer.from(plant("workspaceBlob"), "utf8");
			const bBlobSha = Sha256.parse(
				createHash("sha256").update(bBlobBytes).digest("hex"),
			);
			const putBlob = await app.request(
				machinePaths.uploadWorkspaceBlob(bWorkspace.id, bBlobSha),
				{
					method: "PUT",
					headers: {
						[contractHeader]: contractVersion.machine,
						authorization: `Bearer ${bMachine.token}`,
						"content-type": "application/octet-stream",
					},
					body: bBlobBytes,
				},
			);
			assert.equal(putBlob.status, 200);
			const uploadedArtifact = await app.request(
				paths.uploadArtifact(bDelivery),
				{
					method: "POST",
					headers: {
						cookie: bOwner.cookie,
						[contractHeader]: contractVersion.web,
						"content-type": "text/plain",
						[artifactNameHeader]: encodeURIComponent(
							`${plant("artifactName")}.txt`,
						),
					},
					body: Buffer.from(plant("artifactBytes"), "utf8"),
				},
			);
			assert.equal(uploadedArtifact.status, 201);
			const bArtifactId = UploadedArtifact.parse(await json(uploadedArtifact))
				.artifact.id;
			const imageId = await uploadPng(
				app,
				bOwner,
				bDelivery,
				`${plant("imageName")}.png`,
				Buffer.concat([png, Buffer.from(plant("imageBytes"))]),
			);
			assert.equal(
				(
					await bClient.post(paths.context(bDelivery), {
						patches: [{ op: "set", field: "goal", value: plant("agreement") }],
						base: { goal: "" },
					})
				).status,
				204,
			);
			const posted = await bClient.post(paths.messages(bDelivery), {
				body: `@bserver ${plant("humanMessage")}`,
				images: [imageId],
			});
			assert.equal(posted.status, 201);
			await say(bClient, bDelivery, `@bmachine ${plant("humanMessage")}`);
			const runIds = queuedRunIds(
				await readEvents(
					bClient,
					bDelivery,
					(events) =>
						queuedRunIds(events).length >= 2 &&
						events.some((event) => event.kind === "run.finished"),
				),
			);
			const bOrgInvite = await orgInviteFrom(
				app,
				bOwner,
				bOwner.orgId,
				`${plant("orgInviteEmail")}@example.com`,
			);
			const bInvite = (
				await invite(
					bClient,
					bDelivery,
					`${plant("deliveryInviteEmail")}@example.com`,
				)
			).token;
			const b: Target = {
				orgId: bOwner.orgId,
				deliveryId: bDelivery,
				memberId: bMember.user.id,
				machineId: bMachine.machine.id,
				imageId,
				artifactId: bArtifactId,
				workspaceId: bWorkspace.id,
				blobSha: bBlobSha,
				runIds,
			};

			const freshEvent = async () => {
				const fresh = plant("freshEvent");
				await say(bClient, bDelivery, `@bserver ${fresh}`);
				return fresh;
			};

			const aOwner = await signUpTeam(app, "A owner", "Acme");
			const aRoom = await createDelivery(clientFor(app, aOwner.cookie), {
				title: "A room",
			});
			const aAdmin = await joinOrg(
				app,
				aOwner,
				aOwner.orgId,
				"A admin",
				"admin",
			);
			const aMember = await joinOrg(
				app,
				aOwner,
				aOwner.orgId,
				"A member",
				"member",
			);
			const guest = await signUpTeam(app, "Guest", "Initech");
			for (const person of [aAdmin, aMember, guest]) {
				await seat(app, aOwner, aRoom.id, person);
			}
			const rootPerson = { cookie: root.client.cookie ?? "", user: root.user };
			const rootRoom = await createDelivery(root.client, {
				title: "Root room",
			});
			const rootOrg = rootRoom.orgId;
			assert.ok(rootOrg);
			const standings: Standing[] = [];
			for (const [name, person] of [
				["A owner", aOwner],
				["A admin", aAdmin],
				["A member", aMember],
				["guest of A", guest],
			] as const) {
				standings.push({
					name,
					...person,
					deliveryId: aRoom.id,
					machineToken: await machineOf(app, person),
					inviteTokens: await ownInvites(app, aOwner, aOwner.orgId, aRoom.id),
				});
			}
			standings.push({
				name: "platform admin",
				...rootPerson,
				deliveryId: rootRoom.id,
				machineToken: await machineOf(app, rootPerson),
				inviteTokens: await ownInvites(app, rootPerson, rootOrg, rootRoom.id),
			});

			const snapshot = async () => ({
				deliveries: await store.deliveriesInOrg(b.orgId),
				members: await store.orgMembers(b.orgId),
				room: await store.roomMembers(b.deliveryId),
				orgInvite: await store.orgInvite(hashToken(bOrgInvite)),
				invite: await store.invite(hashToken(bInvite)),
				machines: await store.machinesOf(bOwner.user.id),
				standing: await store.orgStanding(b.orgId, bOwner.user.id),
				image: await store.imageClaim(b.deliveryId, b.imageId),
				runs: await Promise.all(
					b.runIds.map(async (id) => {
						const run = await store.durableRun(id);
						return [run?.status, run?.cancelRequested, run?.stepCount];
					}),
				),
			});
			const before = await snapshot();
			assert.equal(before.orgInvite?.acceptedAt, null);
			assert.equal(before.invite?.acceptedAt, null);

			for (const me of standings) {
				const seen = await sweep(app, me, b, freshEvent);
				const sightings = sightingsIn(seen, markers);
				const mine = allowed[me.name] ?? {};
				const leaks = sightings.filter(
					(sighting) => !mine[sighting.route]?.includes(sighting.kind),
				);
				assert.deepEqual(leaks, [], `${me.name} saw org B's markers`);
				for (const [route, kinds] of Object.entries(mine)) {
					for (const kind of kinds ?? []) {
						assert.ok(
							sightings.some(
								(sighting) =>
									sighting.route === route && sighting.kind === kind,
							),
							`${me.name}'s allowance for ${kind} on ${route} is still used`,
						);
					}
				}
			}

			assert.deepEqual(await snapshot(), before, "org B is unchanged");
			assert.ok(
				!JSON.stringify(await store.eventsAfter(b.deliveryId, 0)).includes(ink),
				"nothing org A wrote reached org B's timeline",
			);

			const bSeen = await sweep(
				app,
				{
					name: "B owner",
					...bOwner,
					deliveryId: bDelivery,
					machineToken: bMachine.token,
					inviteTokens: [bOrgInvite, bInvite],
				},
				b,
				freshEvent,
			);
			assert.deepEqual(
				[
					...new Set(sightingsIn(bSeen, markers).map(({ kind }) => kind)),
				].sort(),
				[...markerKinds].sort(),
				"org B's owner sees every kind of marker",
			);
			const streams = bSeen.filter((answer) => answer.route === "events");
			assert.ok(streams.length > 0);
			for (const answer of streams) {
				assert.ok(
					answer.fresh !== undefined && answer.text.includes(answer.fresh),
					`${answer.call} carried the event made while it was open`,
				);
			}
		});
	}
});
