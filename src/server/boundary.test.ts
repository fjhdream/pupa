import assert from "node:assert/strict";
import { test } from "node:test";
import type { z } from "zod";
import { ApiError } from "../../packages/contract/src/errors.ts";
import { newId, RequestId, TraceId } from "../../packages/contract/src/ids.ts";
import {
	MachineToken,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import { type AnyRoute, pathOf } from "../../packages/contract/src/route.ts";
import {
	contractHeader,
	contractVersion,
	requestIdHeader,
	traceIdHeader,
	traceIdQuery,
} from "../../packages/contract/src/version.ts";
import {
	CreatedOrgInvite,
	InviteToken,
	paths,
	webApi,
} from "../../packages/contract/src/web-api.ts";
import {
	clientFor,
	createDelivery,
	createMachine,
	expectError,
	invite,
	json,
	password,
	servedRoutes,
	setUpAdmin,
	startPupa,
} from "./testing.ts";

const forged = {
	invite: InviteToken.parse(`inv_${"b".repeat(43)}`),
	machine: MachineToken.parse(`pmt_${"c".repeat(43)}`),
};

test("the server mounts exactly the contract's routes that it still serves", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const mounted = pupa.app.routes
		.filter((route) => route.method !== "ALL" && route.path.startsWith("/api/"))
		.map(({ method, path }) => `${method} ${path}`)
		.sort();
	assert.deepEqual(mounted, servedRoutes);
});

test("every route that needs a session answers 401 without a valid one", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const { token } = await invite(ana.client, delivery.id, "bo@example.com");
	const { machine } = await createMachine(ana.client);
	const id = delivery.id;
	const params: {
		[K in keyof typeof webApi]: z.input<(typeof webApi)[K]["params"]>;
	} = {
		session: {},
		login: {},
		logout: {},
		changePassword: {},
		deliveries: {},
		createDelivery: {},
		events: { id },
		messagePage: { id },
		stepPage: { id },
		addAgent: { id },
		agentReadiness: { id },
		postMessage: { id },
		createImageUpload: { id },
		completeImageUpload: { id, imageId: newId.image() },
		uploadImage: { id },
		image: { id, imageId: newId.image() },
		deleteImage: { id, imageId: newId.image() },
		promoteImage: { id, imageId: newId.image() },
		createArtifactUpload: { id },
		completeArtifactUpload: { id, artifactId: newId.artifact() },
		uploadArtifact: { id },
		downloadArtifact: { id, artifactId: newId.artifact() },
		acceptArtifact: { id, artifactId: newId.artifact() },
		createDeliverable: { id },
		requestReview: { id },
		finalizeEdition: { id },
		reopenDelivery: { id },
		updateWorkspacePolicy: { id, workspaceId: newId.workspace() },
		syncWorkspace: { id, workspaceId: newId.workspace() },
		patchContext: { id },
		decideCheck: { id, checkId: newId.check() },
		decideCommand: { id, commandId: newId.ownerCommand() },
		createInvite: { id },
		cancelRun: { id, runId: newId.run() },
		retryRun: { id, runId: newId.run() },
		reconnectMachine: { id: machine.id },
		invite: { token },
		signupWithInvite: { token },
		acceptInvite: { token },
		machines: {},
		createMachine: {},
		revokeMachine: { id: machine.id },
		setMachineAutoApprove: { id: machine.id },
		orgs: {},
		createOrg: {},
		orgDeliveries: { orgId: ana.orgId },
		createOrgDelivery: { orgId: ana.orgId },
		orgMembers: { orgId: ana.orgId },
		createOrgInvite: { orgId: ana.orgId },
		orgInvite: { token },
		signupWithOrgInvite: { token },
		acceptOrgInvite: { token },
		signup: {},
	};
	const needSession = Object.entries(webApi).filter(
		([, route]) => route.access === "session",
	);
	assert.ok(needSession.length > 10);

	for (const cookie of [undefined, "pupa_session=pss_forged", "other=1"]) {
		const client = clientFor(pupa.app, cookie);
		for (const [name, route] of needSession) {
			const path = pathOf(
				route as AnyRoute,
				params[name as keyof typeof webApi],
			);
			const response =
				route.method === "GET"
					? await client.get(path)
					: route.method === "DELETE"
						? await client.delete(path)
						: await client.post(path, {});
			await expectError(response, 401, "unauthenticated");
		}
	}
});

test("the session, login, sign-up, and invite routes need no sign-in", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const { token } = await invite(ana.client, delivery.id, "bo@example.com");
	const toTeam = CreatedOrgInvite.parse(
		await json(
			await ana.client.post(paths.orgInvites(ana.orgId), {
				email: "cy@example.com",
				role: "member",
			}),
		),
	);
	const anonymous = clientFor(pupa.app);

	assert.equal((await anonymous.get(paths.session)).status, 200);
	assert.equal((await anonymous.get(paths.invite(token))).status, 200);
	assert.equal(
		(await anonymous.get(paths.orgInvite(toTeam.token))).status,
		200,
	);
	await expectError(
		await anonymous.get(paths.orgInvite(forged.invite)),
		404,
		"not_found",
	);
	await expectError(
		await anonymous.post(paths.signupWithOrgInvite(forged.invite), {
			displayName: "Eve",
			password,
		}),
		404,
		"not_found",
	);
	assert.equal(
		(
			await anonymous.post(paths.signupWithOrgInvite(toTeam.token), {
				displayName: "Cy",
				password,
			})
		).status,
		201,
	);
	assert.equal(
		(
			await anonymous.post(paths.signup, {
				email: "opal@example.com",
				displayName: "Opal",
				password,
				orgName: "Opal 的团队",
			})
		).status,
		201,
	);
	await expectError(
		await anonymous.post(paths.login, {
			email: "eve@example.com",
			password,
		}),
		401,
		"invalid_credentials",
	);
	await expectError(
		await anonymous.get(paths.invite(forged.invite)),
		404,
		"not_found",
	);
	await expectError(
		await anonymous.post(paths.signupWithInvite(forged.invite), {
			displayName: "Eve",
			password,
		}),
		404,
		"not_found",
	);
	assert.equal(
		(
			await anonymous.post(paths.signupWithInvite(token), {
				displayName: "Bo",
				password,
			})
		).status,
		201,
	);
});

test("a foreign origin, a foreign host, and a non-JSON write are refused", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);

	await expectError(
		await ana.client.post(
			paths.deliveries,
			{ title: "Pwned" },
			{ origin: "https://evil.example" },
		),
		403,
		"forbidden_origin",
	);
	await expectError(
		await ana.client.get(paths.deliveries, { origin: "https://evil.example" }),
		403,
		"forbidden_origin",
	);
	await expectError(
		await pupa.app.request(`http://evil.example${paths.session}`),
		403,
		"forbidden_origin",
	);
	await expectError(
		await pupa.app.request(`https://pupa.example.com${paths.session}`),
		403,
		"forbidden_origin",
	);
	await expectError(
		await pupa.app.request(paths.deliveries, {
			method: "POST",
			headers: {
				"content-type": "text/plain",
				cookie: ana.client.cookie ?? "",
			},
			body: JSON.stringify({ title: "Simple request" }),
		}),
		400,
		"invalid_request",
	);
	assert.equal((await ana.client.get(paths.deliveries)).status, 200);
});

test("a request for the public URL's host is accepted", async (t) => {
	const publicUrl = new URL("https://pupa.example.com");
	const pupa = await startPupa({
		publicUrl,
	});
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const at = (path: string) => new URL(path, publicUrl).href;

	assert.equal(
		(
			await pupa.app.request(at(paths.session), {
				headers: { [contractHeader]: contractVersion.web },
			})
		).status,
		200,
	);
	const created = await pupa.app.request(at(paths.deliveries), {
		method: "POST",
		headers: {
			"content-type": "application/json",
			origin: publicUrl.origin,
			cookie: ana.client.cookie ?? "",
			[contractHeader]: contractVersion.web,
		},
		body: JSON.stringify({ title: "From the public address" }),
	});
	assert.equal(created.status, 201);
	await expectError(
		await pupa.app.request(at(paths.session), {
			headers: { origin: "https://evil.example" },
		}),
		403,
		"forbidden_origin",
	);
	await expectError(
		await pupa.app.request(`https://other.example.com${paths.session}`),
		403,
		"forbidden_origin",
	);
});

test("the machine routes accept only a live machine token and skip the origin rule", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const { machine, token } = await createMachine(ana.client);
	const runId = newId.run();
	const steps = { batch: 0, steps: [{ kind: "note", text: "hi" }] };
	const pull = {
		connectionId: newId.machineConnection(),
		freeSlots: 1,
		waitMs: 0,
	};
	const asMachine = (authorization: string | undefined) => {
		const headers = {
			"content-type": "application/json",
			[contractHeader]: contractVersion.machine,
			...(authorization === undefined ? {} : { authorization }),
		};
		return [
			pupa.app.request(machinePaths.pull, {
				method: "POST",
				headers,
				body: JSON.stringify(pull),
			}),
			pupa.app.request(machinePaths.steps(runId), {
				method: "POST",
				headers,
				body: JSON.stringify(steps),
			}),
			pupa.app.request(machinePaths.result(runId), {
				method: "POST",
				headers,
				body: JSON.stringify({ kind: "replied", reply: "done" }),
			}),
		];
	};

	for (const authorization of [
		undefined,
		`Bearer ${forged.machine}`,
		`Basic ${token}`,
		token,
	]) {
		for (const response of await Promise.all(asMachine(authorization))) {
			await expectError(response, 401, "unauthenticated");
		}
	}
	await expectError(
		await ana.client.post(machinePaths.pull, pull),
		401,
		"unauthenticated",
	);
	await expectError(
		await pupa.app.request(machinePaths.steps(runId), {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[contractHeader]: contractVersion.machine,
				authorization: `Bearer ${token}`,
				origin: "https://evil.example",
			},
			body: JSON.stringify(steps),
		}),
		404,
		"not_found",
	);

	assert.equal(
		(await ana.client.delete(paths.machine(machine.id))).status,
		204,
	);
	await expectError(
		await pupa.app.request(machinePaths.steps(runId), {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[contractHeader]: contractVersion.machine,
				authorization: `Bearer ${token}`,
			},
			body: JSON.stringify(steps),
		}),
		401,
		"unauthenticated",
	);
});

test("a machine token says whose machine it is, until the machine is revoked", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const { machine, token } = await createMachine(ana.client, "studio");
	function self() {
		return pupa.app.request(machinePaths.self, {
			headers: {
				authorization: `Bearer ${token}`,
				[contractHeader]: contractVersion.machine,
			},
		});
	}

	const known = await self();
	assert.equal(known.status, 200);
	assert.deepEqual(await json(known), {
		machineId: machine.id,
		name: "studio",
		ownerId: ana.user.id,
	});

	await ana.client.delete(paths.machine(machine.id));
	await expectError(await self(), 401, "unauthenticated");
});

test("every API answer, an error or a stream included, is marked no-store", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const events = await ana.client.get(paths.events(delivery.id));
	t.after(() => events.body?.cancel());

	const answers = [
		await clientFor(pupa.app).get(paths.session),
		await ana.client.post(paths.messages(delivery.id), { body: "hi" }),
		await ana.client.get("/api/nothing-here"),
		await clientFor(pupa.app).get(paths.deliveries),
		await ana.client.get(paths.deliveries, { origin: "https://evil.example" }),
		await ana.client.post(paths.messages(delivery.id), {
			body: "x".repeat(300_000),
		}),
		events,
	];

	assert.deepEqual(
		answers.map((response) => [
			response.status,
			response.headers.get("cache-control"),
		]),
		[
			[200, "no-store"],
			[201, "no-store"],
			[404, "no-store"],
			[401, "no-store"],
			[403, "no-store"],
			[413, "no-store"],
			[200, "no-store"],
		],
	);
});

test("a request body over 256 kB is refused before it is parsed", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const padding = (bytes: number) => ({
		body: "hi",
		padding: "x".repeat(bytes),
	});

	await expectError(
		await ana.client.post(paths.messages(delivery.id), padding(256 * 1024)),
		413,
		"invalid_request",
	);
	assert.equal(
		(await ana.client.post(paths.messages(delivery.id), padding(250 * 1024)))
			.status,
		201,
	);
});

test("the log of an unhandled error names the path without its token", async (t) => {
	const pupa = await startPupa();
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const { token } = await invite(ana.client, delivery.id, "bo@example.com");
	await pupa.close();
	t.after(() => pupa.close());

	await expectError(
		await clientFor(pupa.app).get(paths.invite(token)),
		500,
		"internal",
	);

	const unhandled = pupa.logged.filter(
		(entry) => entry.event === "http.unhandled",
	);
	assert.equal(unhandled.length, 1);
	assert.equal(unhandled[0]?.path, "/api/invites/inv_…");
	assert.equal(TraceId.safeParse(unhandled[0]?.traceId).success, true);
	assert.equal(RequestId.safeParse(unhandled[0]?.requestId).success, true);
	assert.ok(!JSON.stringify(pupa.logged).includes(token));
});

test("every API response carries trace and request headers, rejects invalid trace input, and correlates unhandled errors", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);

	const validTrace = TraceId.parse("trc_boundary_ok_001");
	const sseTrace = TraceId.parse("trc_boundary_sse_02");
	const okRes = await ana.client.get(paths.deliveries, {
		[traceIdHeader]: validTrace,
	});
	assert.equal(okRes.status, 200);
	assert.equal(okRes.headers.get(traceIdHeader), validTrace);
	assert.equal(
		RequestId.safeParse(okRes.headers.get(requestIdHeader)).success,
		true,
	);

	const sseRes = await ana.client.get(
		`${paths.events(delivery.id)}?${traceIdQuery}=${sseTrace}`,
	);
	t.after(() => sseRes.body?.cancel());
	assert.equal(sseRes.status, 200);
	assert.equal(sseRes.headers.get(traceIdHeader), sseTrace);
	assert.equal(
		RequestId.safeParse(sseRes.headers.get(requestIdHeader)).success,
		true,
	);

	const badHeaderRes = await ana.client.get(paths.deliveries, {
		[traceIdHeader]: "bad trace value!",
	});
	assert.equal(badHeaderRes.status, 200);
	const replacedTrace = badHeaderRes.headers.get(traceIdHeader);
	assert.equal(TraceId.safeParse(replacedTrace).success, true);
	assert.notEqual(replacedTrace, "bad trace value!");

	const guardRejected = await ana.client.get(paths.deliveries, {
		origin: "https://evil.example",
		[traceIdHeader]: validTrace,
	});
	assert.equal(guardRejected.status, 403);
	assert.equal(guardRejected.headers.get(traceIdHeader), validTrace);
	const guardBody = ApiError.parse(await json(guardRejected));
	assert.equal(guardBody.error.code, "forbidden_origin");
	assert.equal(guardBody.error.traceId, validTrace);
	assert.equal(
		guardBody.error.requestId,
		guardRejected.headers.get(requestIdHeader),
	);

	const outdated = await pupa.app.request(paths.session, {
		headers: { [traceIdHeader]: validTrace },
	});
	assert.equal(outdated.status, 426);
	assert.equal(outdated.headers.get(traceIdHeader), validTrace);
	const outdatedBody = ApiError.parse(await json(outdated));
	assert.equal(outdatedBody.error.traceId, validTrace);

	await pupa.close();
	const boomTrace = TraceId.parse("trc_boundary_err_03");
	const boomRes = await ana.client.get(paths.deliveries, {
		[traceIdHeader]: boomTrace,
	});
	assert.equal(boomRes.status, 500);
	assert.equal(boomRes.headers.get(traceIdHeader), boomTrace);
	const boomReqId = boomRes.headers.get(requestIdHeader);
	assert.equal(RequestId.safeParse(boomReqId).success, true);
	const boomBody = ApiError.parse(await json(boomRes));
	assert.equal(boomBody.error.traceId, boomTrace);
	assert.equal(boomBody.error.requestId, boomReqId);

	const unhandled = pupa.logged.find(
		(entry) => entry.event === "http.unhandled" && entry.traceId === boomTrace,
	);
	assert.ok(unhandled !== undefined);
	assert.equal(unhandled.requestId, boomReqId);
});
