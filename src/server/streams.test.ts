import assert from "node:assert/strict";
import { test } from "node:test";
import { paths } from "../../packages/contract/src/web-api.ts";
import {
	clientFor,
	collect,
	createDelivery,
	eventually,
	expectError,
	hasMessage,
	inviteToJoin,
	openEvents,
	password,
	readUntilClosed,
	say,
	sessionCookieOf,
	setUpAdmin,
	startPupa,
} from "./testing.ts";

test("logging out closes that session's event streams at once", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const login = await clientFor(pupa.app).post(paths.login, {
		email: ana.user.email,
		password,
	});
	const laptop = clientFor(pupa.app, sessionCookieOf(login));
	const onLaptop = await openEvents(laptop, delivery.id);
	const onDesk = await openEvents(ana.client, delivery.id);

	assert.equal((await laptop.post(paths.logout)).status, 204);

	const seen = await readUntilClosed(onLaptop, 1000);
	assert.ok(seen.length > 0);
	const after = await say(ana.client, delivery.id, "still here");
	await collect(onDesk, hasMessage(after));
});

test("a stream closes at the next heartbeat once its session has expired", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const pupa = await startPupa({ limits: { heartbeatMs: 20 } });
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const stream = await openEvents(ana.client, delivery.id);
	const early = await openEvents(ana.client, delivery.id);
	await assert.rejects(readUntilClosed(early, 100), /kept the stream open/);

	t.mock.timers.tick(31 * 24 * 60 * 60 * 1000);

	await readUntilClosed(stream, 1000);
});

test("a stream whose reader falls more than 2000 frames behind is closed", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const stalled = await openEvents(ana.client, delivery.id);

	for (let index = 0; index < 2001; index += 1) {
		await say(ana.client, delivery.id, `message ${index}`);
	}

	const read = await readUntilClosed(stalled, 1000);
	assert.ok(read.length < 2001, `${read.length} frames arrived`);
});

test("a session keeps at most 16 event streams open, and gets one back when one closes", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const login = await clientFor(pupa.app).post(paths.login, {
		email: ana.user.email,
		password,
	});
	const laptop = clientFor(pupa.app, sessionCookieOf(login));
	const open: Response[] = [];
	for (let index = 0; index < 16; index += 1) {
		open.push(await openEvents(ana.client, delivery.id));
	}

	await expectError(
		await ana.client.get(paths.events(delivery.id)),
		429,
		"too_many_attempts",
	);
	await openEvents(laptop, delivery.id);

	await open[0]?.body?.cancel();
	await eventually(
		async () =>
			(await ana.client.get(paths.events(delivery.id))).status === 200,
		"a closed stream frees its place",
	);
});

test("a HEAD request on an event stream answers 405 and opens nothing", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const head = (path: string, headers: Record<string, string>) =>
		pupa.app.request(path, {
			method: "HEAD",
			headers: { "content-type": "application/json", ...headers },
		});
	const timers = () =>
		process.getActiveResourcesInfo().filter((kind) => kind === "Timeout")
			.length;
	const before = timers();

	for (let index = 0; index < 17; index += 1) {
		const events = await head(paths.events(delivery.id), {
			cookie: ana.client.cookie ?? "",
		});
		assert.equal(events.status, 405);
	}

	assert.equal(timers(), before, "no heartbeat was left running");
	const open: Response[] = [];
	t.after(() => Promise.all(open.map((stream) => stream.body?.cancel())));
	for (let index = 0; index < 16; index += 1) {
		open.push(await openEvents(ana.client, delivery.id));
	}
});

test("an account keeps at most 64 event streams open across its sessions", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const bo = await inviteToJoin(pupa.app, ana.client, delivery.id, {
		email: "bo@example.com",
		displayName: "Bo",
	});
	const signIn = async () => {
		const login = await clientFor(pupa.app).post(paths.login, {
			email: ana.user.email,
			password,
		});
		return clientFor(pupa.app, sessionCookieOf(login));
	};
	const sessions = [ana.client, await signIn(), await signIn(), await signIn()];
	const fifth = await signIn();
	const open: Response[] = [];
	t.after(() => Promise.all(open.map((stream) => stream.body?.cancel())));
	for (const session of sessions) {
		for (let index = 0; index < 16; index += 1) {
			open.push(await openEvents(session, delivery.id));
		}
	}

	await expectError(
		await fifth.get(paths.events(delivery.id)),
		429,
		"too_many_attempts",
	);
	open.push(await openEvents(bo.client, delivery.id));

	await open[0]?.body?.cancel();
	await eventually(
		async () => (await fifth.get(paths.events(delivery.id))).status === 200,
		"a closed stream frees its place",
	);
});
