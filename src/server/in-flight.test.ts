import assert from "node:assert/strict";
import { test } from "node:test";
import type { Hono } from "hono";
import type { TimelineEvent } from "../../packages/contract/src/events.ts";
import type { DeliveryId } from "../../packages/contract/src/ids.ts";
import {
	contractHeader,
	contractVersion,
} from "../../packages/contract/src/version.ts";
import { DeliveryList, paths } from "../../packages/contract/src/web-api.ts";
import {
	clientFor,
	createDelivery,
	expectError,
	hasMessage,
	json,
	password,
	readEvents,
	say,
	sessionCookieOf,
	setUpAdmin,
	startPupa,
} from "./testing.ts";

const slowPost = (app: Hono, path: string, cookie: string, value: unknown) => {
	const body = new TextEncoder().encode(JSON.stringify(value));
	const reading = Promise.withResolvers<void>();
	const sent = Promise.withResolvers<void>();
	const response = app.request(path, {
		method: "POST",
		headers: {
			cookie,
			"content-type": "application/json",
			"content-length": String(body.length),
			[contractHeader]: contractVersion.web,
		},
		body: new ReadableStream<Uint8Array>(
			{
				async pull(controller) {
					reading.resolve();
					await sent.promise;
					controller.enqueue(body);
					controller.close();
				},
			},
			{ highWaterMark: 0 },
		),
		duplex: "half",
	});
	return { response, reading: reading.promise, send: () => sent.resolve() };
};

type Look = {
	timeline: TimelineEvent[];
	titles: string[];
	logged: string[];
};

const writes: Array<{
	what: string;
	path: (id: DeliveryId) => string;
	body: unknown;
	wrote: (look: Look) => boolean;
}> = [
	{
		what: "creating a delivery",
		path: () => paths.deliveries,
		body: { title: "Late" },
		wrote: ({ titles }) => titles.includes("Late"),
	},
	{
		what: "posting a message",
		path: paths.messages,
		body: { body: "Late" },
		wrote: ({ timeline }) =>
			timeline.some(
				(event) =>
					event.kind === "message.posted" && event.message.body === "Late",
			),
	},
	{
		what: "adding an agent",
		path: paths.agents,
		body: {
			handle: "late",
			displayName: "Late",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
		},
		wrote: ({ timeline }) =>
			timeline.some(
				(event) =>
					event.kind === "member.joined" && event.member.handle === "late",
			),
	},
	{
		what: "creating an invite",
		path: paths.invites,
		body: { email: "late@example.com" },
		wrote: ({ logged }) => logged.includes("invite.created"),
	},
];

for (const { what, path, body, wrote } of writes) {
	test(`a session revoked while ${what} waits for its body writes nothing`, async (t) => {
		const pupa = await startPupa();
		t.after(() => pupa.close());
		const ana = await setUpAdmin(pupa.app);
		const delivery = await createDelivery(ana.client);
		const late = slowPost(
			pupa.app,
			path(delivery.id),
			ana.client.cookie ?? "",
			body,
		);
		await late.reading;

		assert.equal((await ana.client.post(paths.logout)).status, 204);
		late.send();

		await expectError(await late.response, 401, "unauthenticated");
		const login = await clientFor(pupa.app).post(paths.login, {
			email: ana.user.email,
			password,
		});
		const again = clientFor(pupa.app, sessionCookieOf(login));
		const sentinel = await say(again, delivery.id, "after");
		const { deliveries } = DeliveryList.parse(
			await json(await again.get(paths.deliveries)),
		);
		const look: Look = {
			timeline: await readEvents(again, delivery.id, hasMessage(sentinel)),
			titles: deliveries.map((delivery) => delivery.title),
			logged: pupa.logged.map((entry) => entry.event),
		};
		assert.equal(wrote(look), false);
	});
}
