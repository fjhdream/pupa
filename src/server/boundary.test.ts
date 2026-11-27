import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "../contract/ids.ts";
import { MachineToken, machinePaths } from "../contract/machine-api.ts";
import { InviteToken, paths } from "../contract/web-api.ts";
import {
	clientFor,
	createDelivery,
	createMachine,
	expectError,
	invite,
	password,
	setUpAdmin,
	setupCodesIn,
	startPupa,
} from "./testing.ts";

const forged = {
	invite: InviteToken.parse(`inv_${"b".repeat(43)}`),
	machine: MachineToken.parse(`pmt_${"c".repeat(43)}`),
};

test("every route outside sign-in answers 401 without a valid session", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const { token } = await invite(ana.client, delivery.id, "bo@example.com");
	const { machine } = await createMachine(ana.client);
	const runId = newId.run();

	for (const cookie of [undefined, "pupa_session=pss_forged", "other=1"]) {
		const client = clientFor(pupa.app, cookie);
		const calls = [
			client.get(paths.deliveries),
			client.post(paths.deliveries, { title: "x" }),
			client.get(paths.events(delivery.id)),
			client.post(paths.agents(delivery.id), {}),
			client.post(paths.messages(delivery.id), { body: "hi" }),
			client.post(paths.context(delivery.id), { patches: [] }),
			client.post(paths.invites(delivery.id), { email: "eve@example.com" }),
			client.post(paths.cancelRun(delivery.id, runId)),
			client.post(paths.acceptInvite(token)),
			client.post(paths.logout),
			client.get(paths.machines),
			client.post(paths.machines, { name: "x" }),
			client.delete(paths.machine(machine.id)),
			client.get(paths.users),
			client.post(paths.passwordReset(ana.user.id)),
			client.post(paths.revokeMachinesOf(ana.user.id)),
			client.post(paths.password, { current: password, next: password }),
		];
		for (const response of await Promise.all(calls)) {
			await expectError(response, 401, "unauthenticated");
		}
	}
});

test("the session, setup, login, and invite routes need no sign-in", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const { token } = await invite(ana.client, delivery.id, "bo@example.com");
	const anonymous = clientFor(pupa.app);

	assert.equal((await anonymous.get(paths.session)).status, 200);
	assert.equal((await anonymous.get(paths.invite(token))).status, 200);
	await expectError(
		await anonymous.post(paths.setup, {
			email: "eve@example.com",
			displayName: "Eve",
			password,
		}),
		409,
		"setup_done",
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
	const pupa = await startPupa({ publicUrl });
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app, {
		code: setupCodesIn(pupa.logged)[0],
	});
	const at = (path: string) => new URL(path, publicUrl).href;

	assert.equal((await pupa.app.request(at(paths.session))).status, 200);
	const created = await pupa.app.request(at(paths.deliveries), {
		method: "POST",
		headers: {
			"content-type": "application/json",
			origin: publicUrl.origin,
			cookie: ana.client.cookie ?? "",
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
	const asMachine = (authorization: string | undefined) => {
		const headers = {
			"content-type": "application/json",
			...(authorization === undefined ? {} : { authorization }),
		};
		return [
			pupa.app.request(machinePaths.jobs, { headers }),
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
		await ana.client.get(machinePaths.jobs),
		401,
		"unauthenticated",
	);
	await expectError(
		await pupa.app.request(machinePaths.steps(runId), {
			method: "POST",
			headers: {
				"content-type": "application/json",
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
				authorization: `Bearer ${token}`,
			},
			body: JSON.stringify(steps),
		}),
		401,
		"unauthenticated",
	);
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
	assert.ok(!JSON.stringify(pupa.logged).includes(token));
});
