import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	type InviteToken,
	paths,
	Session,
	type User,
} from "../../packages/contract/src/web-api.ts";
import { type EntryKey, newToken } from "./auth.ts";
import type { ServerMode } from "./mode.ts";
import { entryUrl } from "./routes/session.ts";
import { createTestDatabase } from "./test-postgres.ts";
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
	const databaseUrl = await createTestDatabase();
	const key = newToken.entry();
	const pupa = await startPupa({ databaseUrl, mode: local(key) });
	t.after(() => pupa.close());

	assert.deepEqual(
		await sessionOf(await clientFor(pupa.app).get(paths.session)),
		{
			state: "anonymous",
			mode: "local",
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
	const restarted = await startPupa({ databaseUrl, mode: local(nextKey) });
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
	const token = `inv_${"a".repeat(43)}` as InviteToken;

	const sharedOnly: Array<() => Promise<Response>> = [
		() =>
			person.post(paths.setup, {
				email: "eve@example.com",
				displayName: "Eve",
				password: "correct horse battery",
			}),
		() =>
			person.post(paths.login, {
				email: user.email,
				password: "correct horse battery",
			}),
		() => person.post(paths.logout),
		() =>
			person.post(paths.password, {
				current: "correct horse battery",
				next: "another horse battery",
			}),
		() => person.get(paths.users),
		() => person.post(paths.passwordReset(user.id)),
		() => person.post(paths.revokeMachinesOf(user.id)),
		() => person.post(paths.invites(delivery.id), { email: "bo@example.com" }),
		() => person.get(paths.invite(token)),
		() =>
			person.post(paths.signupWithInvite(token), {
				displayName: "Bo",
				password: "correct horse battery",
			}),
		() => person.post(paths.acceptInvite(token)),
		() => person.post(paths.machines, { name: "laptop" }),
	];
	for (const call of sharedOnly) {
		await expectError(await call(), 404, "not_found");
	}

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
