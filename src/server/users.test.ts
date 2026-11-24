import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { PasswordReset, paths, UserList } from "../shared/api.ts";
import { newId, type UserId } from "../shared/ids.ts";
import {
	type Client,
	clientFor,
	createDelivery,
	expectError,
	inviteToJoin,
	json,
	openEvents,
	password,
	pausablePasswords,
	readUntilClosed,
	sessionCookieOf,
	setUpAdmin,
	startPupa,
	tempDir,
} from "./testing.ts";

const signIn = async (
	app: Parameters<typeof clientFor>[0],
	email: string,
	secret: string,
) => {
	const response = await clientFor(app).post(paths.login, {
		email,
		password: secret,
	});
	return response.status === 200
		? clientFor(app, sessionCookieOf(response))
		: response.status;
};

const signedIn = async (client: Client) =>
	(await client.get(paths.deliveries)).status === 200;

const setUp = async (options: Parameters<typeof startPupa>[0] = {}) => {
	const pupa = startPupa(options);
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const bo = await inviteToJoin(pupa.app, ana.client, delivery.id, {
		email: "bo@example.com",
		displayName: "Bo",
	});
	return { pupa, ana, bo, delivery };
};

test("an administrator lists every account, and nobody else may", async (t) => {
	const { pupa, ana, bo } = await setUp();
	t.after(() => pupa.close());

	const response = await ana.client.get(paths.users);

	assert.equal(response.status, 200);
	assert.deepEqual(UserList.parse(await json(response)).users, [
		ana.user,
		bo.user,
	]);
	await expectError(await bo.client.get(paths.users), 403, "forbidden");
	await expectError(
		await clientFor(pupa.app).get(paths.users),
		401,
		"unauthenticated",
	);
});

test("a password reset answers a temporary password once and ends every session of that person", async (t) => {
	const { pupa, ana, bo, delivery } = await setUp();
	t.after(() => pupa.close());
	const boElsewhere = await signIn(pupa.app, "bo@example.com", password);
	assert.ok(typeof boElsewhere !== "number");
	const bosStream = await openEvents(bo.client, delivery.id);

	await expectError(
		await bo.client.post(paths.passwordReset(ana.user.id)),
		403,
		"forbidden",
	);
	await expectError(
		await ana.client.post(paths.passwordReset(newId.user())),
		404,
		"not_found",
	);
	const response = await ana.client.post(paths.passwordReset(bo.user.id));

	assert.equal(response.status, 200);
	const { temporaryPassword } = PasswordReset.parse(await json(response));
	await readUntilClosed(bosStream, 1000);
	assert.equal(await signedIn(bo.client), false);
	assert.equal(await signedIn(boElsewhere), false);
	assert.equal(await signedIn(ana.client), true);
	assert.equal(await signIn(pupa.app, "bo@example.com", password), 401);
	const withTemporary = await signIn(
		pupa.app,
		"bo@example.com",
		temporaryPassword,
	);
	assert.ok(typeof withTemporary !== "number");
	assert.equal(await signedIn(withTemporary), true);
});

test("changing one's password needs the current one and ends one's other sessions", async (t) => {
	const { pupa, bo, delivery } = await setUp();
	t.after(() => pupa.close());
	const other = await signIn(pupa.app, "bo@example.com", password);
	assert.ok(typeof other !== "number");
	const othersStream = await openEvents(other, delivery.id);
	const next = "a brand new passphrase";

	await expectError(
		await bo.client.post(paths.password, { current: "not it", next }),
		401,
		"invalid_credentials",
	);
	await expectError(
		await bo.client.post(paths.password, { current: password, next: "short" }),
		400,
		"invalid_request",
	);
	assert.equal(await signedIn(other), true);
	const changed = await bo.client.post(paths.password, {
		current: password,
		next,
	});

	assert.equal(changed.status, 204);
	await readUntilClosed(othersStream, 1000);
	assert.equal(await signedIn(bo.client), true);
	assert.equal(await signedIn(other), false);
	assert.equal(await signIn(pupa.app, "bo@example.com", password), 401);
	assert.notEqual(await signIn(pupa.app, "bo@example.com", next), 401);
	await expectError(
		await clientFor(pupa.app).post(paths.password, { current: next, next }),
		401,
		"unauthenticated",
	);
});

const sessionCount = (dataDir: string, userId: UserId) => {
	const db = new DatabaseSync(join(dataDir, "pupa.db"), { readOnly: true });
	try {
		return z
			.object({ count: z.number() })
			.parse(
				db
					.prepare("SELECT count(*) AS count FROM sessions WHERE user_id = ?")
					.get(userId),
			).count;
	} finally {
		db.close();
	}
};

test("a sign-in that checked the old password before a reset gets no session", async (t) => {
	const dataDir = tempDir();
	const hashing = pausablePasswords();
	const { pupa, ana, bo } = await setUp({
		dataDir,
		inMemory: false,
		passwords: hashing.passwords,
	});
	t.after(() => pupa.close());
	const checked = hashing.holdNext("verify");
	const signingIn = clientFor(pupa.app).post(paths.login, {
		email: "bo@example.com",
		password,
	});
	await checked.reached;

	const reset = await ana.client.post(paths.passwordReset(bo.user.id));
	checked.release();
	const response = await signingIn;

	assert.equal(reset.status, 200);
	assert.equal(response.headers.get("set-cookie"), null);
	await expectError(response, 401, "invalid_credentials");
	await pupa.close();
	assert.equal(sessionCount(dataDir, bo.user.id), 0);
});

test("a password change that checked the old password before a reset leaves the reset's password in place", async (t) => {
	const hashing = pausablePasswords();
	const { pupa, ana, bo } = await setUp({ passwords: hashing.passwords });
	t.after(() => pupa.close());
	const next = "a brand new passphrase";
	const checked = hashing.holdNext("verify");
	const changing = bo.client.post(paths.password, { current: password, next });
	await checked.reached;

	const reset = await ana.client.post(paths.passwordReset(bo.user.id));
	checked.release();
	const changed = await changing;

	const { temporaryPassword } = PasswordReset.parse(await json(reset));
	await expectError(changed, 401, "unauthenticated");
	assert.equal(await signIn(pupa.app, "bo@example.com", next), 401);
	const withTemporary = await signIn(
		pupa.app,
		"bo@example.com",
		temporaryPassword,
	);
	assert.ok(typeof withTemporary !== "number");
});

test("of two password changes that checked the same current password, only the first to write counts", async (t) => {
	const hashing = pausablePasswords();
	const { pupa, bo } = await setUp({ passwords: hashing.passwords });
	t.after(() => pupa.close());
	const [slow, fast] = ["the slow new passphrase", "the fast new passphrase"];
	const hashed = hashing.holdNext("hash");
	const slowChange = bo.client.post(paths.password, {
		current: password,
		next: slow,
	});
	await hashed.reached;

	const fastChange = await bo.client.post(paths.password, {
		current: password,
		next: fast,
	});
	hashed.release();

	assert.equal(fastChange.status, 204);
	await expectError(await slowChange, 401, "invalid_credentials");
	assert.equal(await signedIn(bo.client), true);
	assert.equal(await signIn(pupa.app, "bo@example.com", slow), 401);
	assert.notEqual(await signIn(pupa.app, "bo@example.com", fast), 401);
});
