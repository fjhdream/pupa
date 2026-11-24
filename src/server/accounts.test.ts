import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { z } from "zod";
import { ApiError, paths, Session, SignedIn } from "../shared/api.ts";
import {
	clientFor,
	createDelivery,
	createMachine,
	expectError,
	invite,
	json,
	password,
	sessionCookieOf,
	setUpAdmin,
	startPupa,
	tempDir,
} from "./testing.ts";

const sessionOf = async (response: Response) =>
	Session.parse(await json(response));

test("setup creates the administrator once and signs them in", async (t) => {
	const pupa = startPupa();
	t.after(() => pupa.close());
	const anonymous = clientFor(pupa.app);

	assert.deepEqual(await sessionOf(await anonymous.get(paths.session)), {
		state: "setup",
	});

	const response = await anonymous.post(paths.setup, {
		email: "  Ana@Example.com ",
		displayName: "Ana Lima",
		password,
	});

	assert.equal(response.status, 201);
	const { user } = SignedIn.parse(await json(response));
	assert.deepEqual(user, {
		id: user.id,
		email: "ana@example.com",
		displayName: "Ana Lima",
		isAdmin: true,
	});
	const setCookie = response.headers.get("set-cookie") ?? "";
	for (const attribute of [
		"HttpOnly",
		"SameSite=Lax",
		"Path=/",
		"Max-Age=2592000",
	]) {
		assert.ok(setCookie.includes(attribute), `${attribute} in ${setCookie}`);
	}
	assert.ok(!setCookie.includes("Secure"));
	const admin = clientFor(pupa.app, sessionCookieOf(response));
	assert.deepEqual(await sessionOf(await admin.get(paths.session)), {
		state: "signed-in",
		user,
	});
	assert.deepEqual(await sessionOf(await anonymous.get(paths.session)), {
		state: "anonymous",
	});
	for (const client of [anonymous, admin]) {
		await expectError(
			await client.post(paths.setup, {
				email: "eve@example.com",
				displayName: "Eve",
				password,
			}),
			409,
			"setup_done",
		);
	}
});

test("the session cookie is Secure when the public URL is https", async (t) => {
	const pupa = startPupa({ publicUrl: new URL("https://pupa.example.com") });
	t.after(() => pupa.close());

	const response = await pupa.app.request(
		`https://pupa.example.com${paths.setup}`,
		{
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: "https://pupa.example.com",
			},
			body: JSON.stringify({
				email: "ana@example.com",
				displayName: "Ana",
				password,
			}),
		},
	);

	assert.equal(response.status, 201);
	assert.match(response.headers.get("set-cookie") ?? "", /; Secure/);
});

test("login signs in, logout ends that session only", async (t) => {
	const pupa = startPupa();
	t.after(() => pupa.close());
	const admin = await setUpAdmin(pupa.app);
	const anonymous = clientFor(pupa.app);

	const login = await anonymous.post(paths.login, {
		email: "ANA@example.com",
		password,
	});

	assert.equal(login.status, 200);
	assert.deepEqual(SignedIn.parse(await json(login)).user, admin.user);
	const laptop = clientFor(pupa.app, sessionCookieOf(login));
	assert.equal(
		(await sessionOf(await laptop.get(paths.session))).state,
		"signed-in",
	);

	const logout = await laptop.post(paths.logout);

	assert.equal(logout.status, 204);
	assert.match(
		logout.headers.get("set-cookie") ?? "",
		/^pupa_session=;.*Max-Age=0/,
	);
	assert.equal(
		(await sessionOf(await laptop.get(paths.session))).state,
		"anonymous",
	);
	await expectError(await laptop.post(paths.logout), 401, "unauthenticated");
	await expectError(await laptop.get(paths.deliveries), 401, "unauthenticated");
	assert.equal(
		(await sessionOf(await admin.client.get(paths.session))).state,
		"signed-in",
	);
});

const failedLogin = async (
	client: ReturnType<typeof clientFor>,
	email: string,
	attempt: string,
) => {
	const started = performance.now();
	const response = await client.post(paths.login, { email, password: attempt });
	const elapsedMs = performance.now() - started;
	assert.equal(response.status, 401);
	assert.equal(response.headers.get("set-cookie"), null);
	return { error: ApiError.parse(await json(response)).error, elapsedMs };
};

const median = (values: number[]) =>
	[...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

test("a wrong password and an unknown email look the same", async (t) => {
	const pupa = startPupa();
	t.after(() => pupa.close());
	await setUpAdmin(pupa.app);
	const anonymous = clientFor(pupa.app);

	const wrongPassword = [];
	const unknownEmail = [];
	for (let round = 0; round < 3; round += 1) {
		wrongPassword.push(
			await failedLogin(anonymous, "ana@example.com", "not the password"),
		);
		unknownEmail.push(
			await failedLogin(anonymous, "nobody@example.com", password),
		);
	}

	assert.deepEqual(
		new Set(
			[...wrongPassword, ...unknownEmail].map(({ error }) =>
				JSON.stringify(error),
			),
		).size,
		1,
	);
	assert.equal(wrongPassword[0]?.error.code, "invalid_credentials");
	const known = median(wrongPassword.map(({ elapsedMs }) => elapsedMs));
	const unknown = median(unknownEmail.map(({ elapsedMs }) => elapsedMs));
	assert.ok(
		unknown > known / 3,
		`an unknown email took ${unknown}ms, a wrong password ${known}ms`,
	);
});

test("the sixth failed login is refused until ten minutes pass", async (t) => {
	const pupa = startPupa();
	t.after(() => pupa.close());
	await setUpAdmin(pupa.app);
	const anonymous = clientFor(pupa.app);
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

	for (let attempt = 1; attempt <= 5; attempt += 1) {
		await expectError(
			await anonymous.post(paths.login, {
				email: "ana@example.com",
				password: `guess ${attempt}`,
			}),
			401,
			"invalid_credentials",
		);
	}
	const correct = { email: "ana@example.com", password };

	await expectError(
		await anonymous.post(paths.login, correct),
		429,
		"too_many_attempts",
	);
	await expectError(
		await anonymous.post(paths.login, {
			email: "bo@example.com",
			password: "guess",
		}),
		401,
		"invalid_credentials",
	);
	t.mock.timers.tick(9 * 60_000);
	await expectError(
		await anonymous.post(paths.login, correct),
		429,
		"too_many_attempts",
	);
	t.mock.timers.tick(60_000);
	assert.equal((await anonymous.post(paths.login, correct)).status, 200);
});

const sha256 = (text: string) =>
	createHash("sha256").update(text).digest("hex");

test("the database keeps hashes, never a password or a token", async (t) => {
	const dataDir = tempDir();
	const pupa = startPupa({ dataDir, inMemory: false });
	t.after(() => pupa.close());
	const admin = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(admin.client);
	const { token: inviteToken } = await invite(
		admin.client,
		delivery.id,
		"bo@example.com",
	);
	const { token: machineToken } = await createMachine(admin.client);
	const sessionToken = admin.client.cookie?.split("=")[1] ?? "";
	await pupa.close();

	const path = join(dataDir, "pupa.db");
	const bytes = readFileSync(path).toString("latin1");
	for (const secret of [password, sessionToken, inviteToken, machineToken]) {
		assert.ok(secret.length > 0);
		assert.ok(!bytes.includes(secret), "a secret is stored in plain text");
	}
	const db = new DatabaseSync(path, { readOnly: true });
	t.after(() => db.close());
	const column = (sql: string) =>
		z.object({ value: z.string() }).parse(db.prepare(sql).get()).value;
	assert.match(column("SELECT password_hash AS value FROM users"), /^scrypt\$/);
	assert.equal(
		column("SELECT token_hash AS value FROM sessions"),
		sha256(sessionToken),
	);
	assert.equal(
		column("SELECT token_hash AS value FROM invites"),
		sha256(inviteToken),
	);
	assert.equal(
		column("SELECT token_hash AS value FROM machines"),
		sha256(machineToken),
	);
});
