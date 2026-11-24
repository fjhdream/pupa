import assert from "node:assert/strict";
import { test } from "node:test";
import { paths } from "../shared/api.ts";
import {
	clientFor,
	collect,
	createDelivery,
	eventually,
	expectError,
	hasMessage,
	openEvents,
	password,
	readUntilClosed,
	say,
	sessionCookieOf,
	setUpAdmin,
	startPupa,
} from "./testing.ts";

test("logging out closes that session's event streams at once", async (t) => {
	const pupa = startPupa();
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
	const pupa = startPupa({ limits: { heartbeatMs: 20 } });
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
	const pupa = startPupa();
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
	const pupa = startPupa();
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
