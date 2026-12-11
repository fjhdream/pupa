import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { z } from "zod";
import { ApiError } from "../../../../packages/contract/src/errors.ts";
import {
	contractHeader,
	contractVersion,
} from "../../../../packages/contract/src/version.ts";
import {
	paths,
	Session,
	SignedIn,
} from "../../../../packages/contract/src/web-api.ts";
import { createTestDatabase } from "../../test-postgres.ts";
import {
	clientFor,
	createDelivery,
	createMachine,
	expectError,
	invite,
	inviteToJoin,
	json,
	openEvents,
	password,
	readUntilClosed,
	sessionCookieOf,
	setUpAdmin,
	setupCodesIn,
	startPupa,
	tempDir,
} from "../../testing.ts";

const sessionOf = async (response: Response) =>
	Session.parse(await json(response));

test("setup creates the administrator once and signs them in", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const anonymous = clientFor(pupa.app);

	assert.deepEqual(await sessionOf(await anonymous.get(paths.session)), {
		state: "setup",
		needsCode: false,
		orgSignup: false,
	});
	assert.deepEqual(setupCodesIn(pupa.logged), []);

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
		mode: "shared",
		orgSignup: false,
	});
	assert.deepEqual(await sessionOf(await anonymous.get(paths.session)), {
		state: "anonymous",
		mode: "shared",
		orgSignup: false,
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
	const pupa = await startPupa({
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: new URL("https://pupa.example.com"),
		},
	});
	t.after(() => pupa.close());
	const [code] = setupCodesIn(pupa.logged);

	const response = await pupa.app.request(
		`https://pupa.example.com${paths.setup}`,
		{
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: "https://pupa.example.com",
				[contractHeader]: contractVersion.web,
			},
			body: JSON.stringify({
				email: "ana@example.com",
				displayName: "Ana",
				password,
				code,
			}),
		},
	);

	assert.equal(response.status, 201);
	assert.match(response.headers.get("set-cookie") ?? "", /; Secure/);
});

test("login signs in, logout ends that session only", async (t) => {
	const pupa = await startPupa();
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

test("signing in from a browser that is already signed in ends the session it had and closes its streams", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const bo = await inviteToJoin(pupa.app, ana.client, delivery.id, {
		email: "bo@example.com",
		displayName: "Bo",
	});
	const anasStream = await openEvents(ana.client, delivery.id);

	const login = await ana.client.post(paths.login, {
		email: bo.user.email,
		password,
	});

	assert.equal(login.status, 200);
	await readUntilClosed(anasStream);
	assert.equal(
		(await sessionOf(await ana.client.get(paths.session))).state,
		"anonymous",
	);
	const browser = clientFor(pupa.app, sessionCookieOf(login));
	assert.deepEqual(await sessionOf(await browser.get(paths.session)), {
		state: "signed-in",
		user: bo.user,
		mode: "shared",
		orgSignup: false,
	});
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
	const pupa = await startPupa();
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
				JSON.stringify({
					code: error.code,
					message: error.message,
					hasTraceId: error.traceId !== undefined,
					hasRequestId: error.requestId !== undefined,
				}),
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

const reachable = {
	kind: "shared",
	host: "0.0.0.0",
	publicUrl: undefined,
} as const;

test("a server that other computers can reach asks for the setup code from its log", async (t) => {
	const dataDir = tempDir();
	const databaseUrl = await createTestDatabase();
	const first = await startPupa({ mode: reachable, dataDir, databaseUrl });
	const anonymous = clientFor(first.app);
	const admin = {
		email: "ana@example.com",
		displayName: "Ana Lima",
		password,
	};

	assert.deepEqual(await sessionOf(await anonymous.get(paths.session)), {
		state: "setup",
		needsCode: true,
		orgSignup: false,
	});
	await first.close();
	const second = await startPupa({ mode: reachable, dataDir, databaseUrl });
	t.after(() => second.close());
	const [old] = setupCodesIn(first.logged);
	const codes = setupCodesIn(second.logged);
	assert.equal(codes.length, 1);
	const [code] = codes;
	assert.ok(old !== undefined && code !== undefined && old !== code);
	assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
	const client = clientFor(second.app);

	for (const attempt of [{}, { code: old }, { code: "AAAA-BBBB-CCCC" }]) {
		await expectError(
			await client.post(paths.setup, { ...admin, ...attempt }),
			403,
			"forbidden",
		);
	}
	const typed = code.toLowerCase().replaceAll("-", " ");
	assert.equal(
		(await client.post(paths.setup, { ...admin, code: typed })).status,
		201,
	);
	await second.close();
	const third = await startPupa({ mode: reachable, dataDir, databaseUrl });
	t.after(() => third.close());
	assert.deepEqual(setupCodesIn(third.logged), []);
});

test("a public URL alone makes setup ask for the code", async (t) => {
	const pupa = await startPupa({
		mode: {
			kind: "shared",
			host: "127.0.0.1",
			publicUrl: new URL("http://192.168.1.20:8787"),
		},
	});
	t.after(() => pupa.close());

	assert.equal(setupCodesIn(pupa.logged).length, 1);
	await expectError(
		await clientFor(pupa.app).post(paths.setup, {
			email: "ana@example.com",
			displayName: "Ana",
			password,
		}),
		403,
		"forbidden",
	);
});

const timedLogin = async (
	client: ReturnType<typeof clientFor>,
	attempt: string,
) => {
	const started = performance.now();
	const response = await client.post(paths.login, {
		email: "ana@example.com",
		password: attempt,
	});
	return { status: response.status, elapsedMs: performance.now() - started };
};

type Timed = Awaited<ReturnType<typeof timedLogin>>;

test("after five failures each sign-in for that email waits longer, and the right password still signs in", async (t) => {
	const delay = { first: 400, max: 800 };
	const pupa = await startPupa({ limits: { signInDelayMs: delay } });
	t.after(() => pupa.close());
	await setUpAdmin(pupa.app);
	const anonymous = clientFor(pupa.app);

	const free: Timed[] = [];
	for (let attempt = 1; attempt <= 5; attempt += 1) {
		free.push(await timedLogin(anonymous, `guess ${attempt}`));
	}
	const slowed: Timed[] = [];
	for (let attempt = 6; attempt <= 9; attempt += 1) {
		slowed.push(await timedLogin(anonymous, `guess ${attempt}`));
	}
	const [wrong, right] = await Promise.all([
		timedLogin(anonymous, "guess 10"),
		timedLogin(anonymous, password),
	]);
	const afterwards = await timedLogin(anonymous, "guess 11");

	assert.ok(
		free.every(
			({ status, elapsedMs }) => status === 401 && elapsedMs < delay.first,
		),
	);
	assert.deepEqual(
		slowed.map(({ status }) => status),
		[401, 401, 401, 401],
	);
	for (const [index, waited] of [400, 800, 800, 800].entries()) {
		const elapsedMs = slowed[index]?.elapsedMs ?? 0;
		assert.ok(elapsedMs >= waited, `attempt ${index + 6} took ${elapsedMs}ms`);
	}
	assert.equal(wrong.status, 401);
	assert.equal(right.status, 200);
	assert.ok(right.elapsedMs >= 2 * delay.max, "one attempt at a time");
	assert.equal(afterwards.status, 401);
	assert.ok(afterwards.elapsedMs < delay.first);
	const other = await clientFor(pupa.app).post(paths.login, {
		email: "bo@example.com",
		password,
	});
	assert.equal(other.status, 401);
});

test("password checks beyond the queue are refused with 429", async (t) => {
	const pupa = await startPupa({
		limits: { hashing: { concurrency: 1, queue: 1 } },
	});
	t.after(() => pupa.close());
	await setUpAdmin(pupa.app);

	const statuses = await Promise.all(
		Array.from({ length: 6 }, async (_, index) => {
			const response = await clientFor(pupa.app).post(paths.login, {
				email: `nobody-${index}@example.com`,
				password,
			});
			const { code } = ApiError.parse(await json(response)).error;
			return `${response.status} ${code}`;
		}),
	);

	assert.ok(statuses.includes("429 too_many_attempts"), statuses.join(", "));
	assert.ok(
		statuses.every((status) =>
			["401 invalid_credentials", "429 too_many_attempts"].includes(status),
		),
		statuses.join(", "),
	);
	assert.equal(
		(
			await clientFor(pupa.app).post(paths.login, {
				email: "ana@example.com",
				password,
			})
		).status,
		200,
	);
});

const sha256 = (text: string) =>
	createHash("sha256").update(text).digest("hex");

test("the database keeps hashes, never a password or a token", async (t) => {
	const pupa = await startPupa();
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

	const db = new pg.Client({ connectionString: pupa.databaseUrl });
	await db.connect();
	t.after(() => db.end());
	const dumped = await db.query<{ value: string | null }>(`
		SELECT email AS value FROM users
		UNION ALL SELECT display_name FROM users
		UNION ALL SELECT password_hash FROM users
		UNION ALL SELECT token_hash FROM sessions
		UNION ALL SELECT title FROM deliveries
		UNION ALL SELECT brief FROM deliveries
		UNION ALL SELECT payload FROM events
		UNION ALL SELECT token_hash FROM invites
		UNION ALL SELECT email FROM invites
		UNION ALL SELECT token_hash FROM machines
		UNION ALL SELECT name FROM machines
	`);
	const bytes = dumped.rows.map((row) => row.value ?? "").join("\n");
	for (const secret of [password, sessionToken, inviteToken, machineToken]) {
		assert.ok(secret.length > 0);
		assert.ok(!bytes.includes(secret), "a secret is stored in plain text");
	}
	const column = async (sql: string) =>
		z.object({ value: z.string() }).parse((await db.query(sql)).rows[0]).value;
	assert.match(
		await column("SELECT password_hash AS value FROM users"),
		/^scrypt\$/,
	);
	assert.equal(
		await column("SELECT token_hash AS value FROM sessions"),
		sha256(sessionToken),
	);
	assert.equal(
		await column("SELECT token_hash AS value FROM invites"),
		sha256(inviteToken),
	);
	assert.equal(
		await column("SELECT token_hash AS value FROM machines"),
		sha256(machineToken),
	);
});
