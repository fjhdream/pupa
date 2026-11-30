import assert from "node:assert/strict";
import { test } from "node:test";
import type { TimelineEvent } from "../../packages/contract/src/events.ts";
import type { DeliveryId, ImageId } from "../../packages/contract/src/ids.ts";
import { imageNameHeader } from "../../packages/contract/src/images.ts";
import { versionHeaders } from "../../packages/contract/src/version.ts";
import {
	PostMessageResponse,
	paths,
	UploadedImage,
} from "../../packages/contract/src/web-api.ts";
import {
	addAgent,
	type Client,
	createDelivery,
	createMachine,
	finishedRuns,
	hasMessage,
	inviteToJoin,
	json,
	openReadyMachine,
	queuedRunIds,
	readEvents,
	say,
	setUpAdmin,
	startPupa,
} from "./testing.ts";

const oneId = "cmsg_0123456789abcdef";

const post = async (
	client: Client,
	deliveryId: DeliveryId,
	body: string,
	clientMessageId?: string,
	images?: ImageId[],
) => {
	const response = await client.post(paths.messages(deliveryId), {
		body,
		clientMessageId,
		images,
	});
	assert.equal(response.status, 201);
	return PostMessageResponse.parse(await json(response)).messageId;
};

// The stream replays a room in order, so once a message posted last has
// arrived, everything stored before it has too.
const timeline = async (
	client: Client,
	deliveryId: DeliveryId,
	also: (events: TimelineEvent[]) => boolean = () => true,
) => {
	const last = await say(client, deliveryId, "that is all");
	return readEvents(
		client,
		deliveryId,
		(events) => hasMessage(last)(events) && also(events),
	);
};

const storedWith = (events: TimelineEvent[], body: string) =>
	events.flatMap((event) =>
		event.kind === "message.posted" && event.message.body === body
			? [event.message.id]
			: [],
	);

test("a message sent again with its client ID is stored once and runs its agent once", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	await addAgent(ana.client, delivery.id, "claude");

	const body = "@claude check the build";
	const first = await post(ana.client, delivery.id, body, oneId);
	const again = await post(ana.client, delivery.id, body, oneId);
	const events = await timeline(ana.client, delivery.id, finishedRuns(1));

	assert.deepEqual(
		{
			answers: [first, again],
			stored: storedWith(events, body),
			runs: queuedRunIds(events).length,
		},
		{ answers: [first, first], stored: [first], runs: 1 },
	);
});

test("two posts of one message with an image, sent at the same time, store it once", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const uploaded = await pupa.app.request(paths.uploadImage(delivery.id), {
		method: "POST",
		headers: {
			...versionHeaders("web"),
			cookie: ana.client.cookie ?? "",
			"content-type": "image/png",
			[imageNameHeader]: "dot.png",
		},
		body: Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
			"base64",
		),
	});
	assert.equal(uploaded.status, 201);
	const { image } = UploadedImage.parse(await json(uploaded));

	const body = "sent twice at once";
	const answers = await Promise.all([
		post(ana.client, delivery.id, body, oneId, [image.id]),
		post(ana.client, delivery.id, body, oneId, [image.id]),
	]);
	const events = await timeline(ana.client, delivery.id);

	assert.deepEqual(
		{ answers, stored: storedWith(events, body) },
		{ answers: [answers[0], answers[0]], stored: [answers[0]] },
	);
});

test("a repeat gets the first answer after its agent can no longer be mentioned", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const { machine, token } = await createMachine(ana.client);
	t.after(await openReadyMachine(pupa.app, token));
	await addAgent(ana.client, delivery.id, "claude", {
		kind: "machine",
		machineId: machine.id,
		acceptsRoomCommands: true,
	});

	const body = "@claude run the checks";
	const first = await post(ana.client, delivery.id, body, oneId);
	const revoked = await ana.client.delete(paths.machine(machine.id));
	assert.equal(revoked.status, 204);

	assert.equal(await post(ana.client, delivery.id, body, oneId), first);
});

test("a refused post leaves its client ID free, so sending it again is refused again", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);

	const request = {
		body: "see the screenshot",
		images: ["img_0123456789abcdef"],
		clientMessageId: oneId,
	};
	const statuses = [];
	for (const _ of [1, 2]) {
		const response = await ana.client.post(
			paths.messages(delivery.id),
			request,
		);
		await response.body?.cancel();
		statuses.push(response.status);
	}

	assert.deepEqual(statuses, [404, 404]);
});

test("a client ID is one person's in one room, and a post without one is stored each time", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const room = await createDelivery(ana.client, { title: "Room" });
	const other = await createDelivery(ana.client, { title: "Other room" });
	const bo = await inviteToJoin(pupa.app, ana.client, room.id, {
		email: "bo@example.com",
		displayName: "Bo",
	});

	const body = "the same words";
	const anaInRoom = await post(ana.client, room.id, body, oneId);
	const boInRoom = await post(bo.client, room.id, body, oneId);
	const anaInOther = await post(ana.client, other.id, body, oneId);
	const plain = await post(ana.client, room.id, body);
	const plainAgain = await post(ana.client, room.id, body);

	assert.deepEqual(storedWith(await timeline(ana.client, room.id), body), [
		anaInRoom,
		boInRoom,
		plain,
		plainAgain,
	]);
	assert.deepEqual(storedWith(await timeline(ana.client, other.id), body), [
		anaInOther,
	]);
});
