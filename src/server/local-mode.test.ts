import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { ApiError } from "../../packages/contract/src/errors.ts";
import {
	type AnyRoute,
	fillPattern,
} from "../../packages/contract/src/route.ts";
import {
	paths,
	Session,
	type User,
	webApi,
} from "../../packages/contract/src/web-api.ts";
import { type EntryKey, newToken } from "./auth.ts";
import type { ServerMode } from "./mode.ts";
import { entryUrl } from "./routes/session.ts";
import { defaultOrgId } from "./store.ts";
import {
	clientFor,
	createDelivery,
	expectError,
	json,
	sessionCookieOf,
	setUpAdmin,
	startPupa,
	tempDir,
} from "./testing.ts";

const local = (entryKey: EntryKey): ServerMode => {
	const root = tempDir();
	return {
		kind: "local",
		person: { displayName: "Ana Lima" },
		entryKey,
		computer: {
			bindingDir: join(root, "machine"),
			workspaceDir: join(root, "Pupa"),
			machineName: "这台电脑",
			connect: async () => "stopped",
		},
	};
};

// The routes a local server serves. Every other route in webApi is for a
// shared server only, so a route added there is checked below unless it is
// named here. The org routes stay, since a local server keeps the default org.
const servedLocally = new Set<keyof typeof webApi>([
	"session",
	"deliveries",
	"createDelivery",
	"events",
	"addAgent",
	"agentReadiness",
	"postMessage",
	"uploadImage",
	"createImageUpload",
	"completeImageUpload",
	"image",
	"deleteImage",
	"patchContext",
	"cancelRun",
	"retryRun",
	"reconnectMachine",
	"machines",
	"revokeMachine",
	"desktopReconnect",
	"reconnectDesktop",
	"orgs",
	"createOrg",
	"orgDeliveries",
	"createOrgDelivery",
	"orgMembers",
	"setOrgCapability",
]);

const entryPath = (key: string) => {
	const url = new URL(entryUrl("http://127.0.0.1:1", key as EntryKey));
	return `${url.pathname}${url.search}`;
};

const sessionOf = async (response: Response) =>
	Session.parse(await json(response));

const enter = async (
	pupa: Awaited<ReturnType<typeof startPupa>>,
	key: string,
	cookie?: string,
) => {
	const response = await pupa.app.request(entryPath(key), {
		headers: cookie === undefined ? {} : { cookie },
	});
	assert.equal(response.status, 302);
	assert.equal(response.headers.get("location"), "/");
	return response;
};

const signedInUser = async (
	pupa: Awaited<ReturnType<typeof startPupa>>,
	cookie: string,
): Promise<User> => {
	const session = await sessionOf(
		await clientFor(pupa.app, cookie).get(paths.session),
	);
	assert.equal(session.state, "signed-in");
	assert.ok(session.state === "signed-in");
	assert.equal(session.mode, "local");
	return session.user;
};

test("a local server never asks for setup and signs its one person in only through the entry link", async (t) => {
	const dataDir = tempDir();
	const key = newToken.entry();
	const pupa = await startPupa({ dataDir, mode: local(key) });
	t.after(() => pupa.close());

	assert.deepEqual(
		await sessionOf(await clientFor(pupa.app).get(paths.session)),
		{
			state: "anonymous",
			mode: "local",
			orgSignup: false,
		},
	);
	for (const wrong of [newToken.entry(), "pek_short", "", key.toUpperCase()]) {
		const response = await enter(pupa, wrong);
		assert.equal(response.headers.get("set-cookie"), null);
	}
	const bare = await pupa.app.request("/enter");
	assert.equal(bare.status, 302);
	assert.equal(bare.headers.get("set-cookie"), null);

	const cookie = sessionCookieOf(await enter(pupa, key));
	const person = await signedInUser(pupa, cookie);
	assert.equal(person.displayName, "Ana Lima");
	assert.equal(person.isAdmin, true);

	const again = await enter(pupa, key, cookie);
	assert.equal(again.headers.get("set-cookie"), null);
	assert.equal((await signedInUser(pupa, cookie)).id, person.id);
	const elsewhere = sessionCookieOf(await enter(pupa, key));
	assert.equal((await signedInUser(pupa, elsewhere)).id, person.id);

	await pupa.close();
	const nextKey = newToken.entry();
	const restarted = await startPupa({ dataDir, mode: local(nextKey) });
	t.after(() => restarted.close());
	assert.equal((await enter(restarted, key)).headers.get("set-cookie"), null);
	assert.equal((await signedInUser(restarted, cookie)).id, person.id);
	const fresh = sessionCookieOf(await enter(restarted, nextKey));
	assert.equal((await signedInUser(restarted, fresh)).id, person.id);
});

test("a local server answers 404 to every route only a shared server has", async (t) => {
	const key = newToken.entry();
	const pupa = await startPupa({ mode: local(key) });
	t.after(() => pupa.close());
	const person = clientFor(pupa.app, sessionCookieOf(await enter(pupa, key)));
	const user = await signedInUser(pupa, person.cookie ?? "");
	const workspaceDir = tempDir();
	const delivery = await createDelivery(person, {
		title: "Ship the beta",
		workspaceDir,
	});
	assert.equal(delivery.workspaceDir, realpathSync(workspaceDir));

	// Path values this server has, so a route mounted here by mistake would
	// find what it names instead of answering 404 for something missing.
	const values = [delivery.id, user.id, defaultOrgId, `inv_${"a".repeat(43)}`];
	const pathTo = (route: AnyRoute) =>
		fillPattern(
			route.pattern,
			Object.fromEntries(
				[...route.pattern.matchAll(/:(\w+)/g)].map(([, param = ""]) => {
					const schema =
						route.params instanceof z.ZodObject
							? route.params.shape[param]
							: undefined;
					return [
						param,
						values.find((value) => schema?.safeParse(value).success),
					];
				}),
			),
		);
	const sharedOnly = Object.entries(webApi).filter(
		([name]) => !servedLocally.has(name as keyof typeof webApi),
	);
	const answers: string[] = [];
	for (const [name, route] of sharedOnly) {
		const path = pathTo(route);
		const response = await {
			GET: () => person.get(path),
			POST: () => person.post(path),
			DELETE: () => person.delete(path),
		}[route.method]();
		const reply = ApiError.safeParse(await response.json().catch(() => null));
		answers.push(`${name} ${response.status} ${reply.data?.error.code}`);
	}
	assert.deepEqual(
		answers,
		sharedOnly.map(([name]) => `${name} 404 not_found`),
	);

	assert.equal((await person.get(paths.deliveries)).status, 200);
	assert.equal((await person.get(paths.machines)).status, 200);
	assert.deepEqual(await json(await person.get(paths.desktopReconnect)), {
		needed: false,
	});
	assert.equal((await signedInUser(pupa, person.cookie ?? "")).id, user.id);
});

test("a local server answers only requests addressed to this computer", async (t) => {
	const key = newToken.entry();
	const pupa = await startPupa({ mode: local(key) });
	t.after(() => pupa.close());

	const far = await pupa.app.request(
		`http://192.168.1.20:8787${entryPath(key)}`,
	);
	assert.equal(far.status, 403);
	assert.equal(far.headers.get("set-cookie"), null);
	await expectError(
		await pupa.app.request(`http://pupa.example.com${paths.session}`),
		403,
		"forbidden_origin",
	);
});

test("a shared server has no entry link and no computer of its own", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());

	const response = await pupa.app.request(entryPath(newToken.entry()));
	assert.equal(response.status, 404);
	assert.equal(response.headers.get("set-cookie"), null);
	assert.equal(
		(await sessionOf(await clientFor(pupa.app).get(paths.session))).state,
		"setup",
	);
	const admin = await setUpAdmin(pupa.app);
	assert.deepEqual(await json(await admin.client.get(paths.desktopReconnect)), {
		needed: false,
	});
	await expectError(
		await admin.client.post(paths.desktopReconnect),
		404,
		"not_found",
	);
	assert.deepEqual(await json(await admin.client.get(paths.machines)), {
		machines: [],
	});
});
