import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../../packages/contract/src/errors.ts";
import {
	DeliveryList,
	MachineList,
	OrgList,
	paths,
	UserList,
} from "../../packages/contract/src/web-api.ts";
import { defaultOrgId } from "./store.ts";
import { invite, json, password, setUpAdmin, startPupa } from "./testing.ts";

const nul = "a\u0000b";

async function rejected(response: Response) {
	assert.equal(response.status, 400);
	const error = ApiError.parse(await json(response)).error;
	assert.equal(error.code, "invalid_request");
	assert.match(error.message, /NUL/);
}

test("a NUL in a title, name, or brief is rejected and nothing is stored", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const { client } = await setUpAdmin(pupa.app);
	async function deliveries() {
		const response = await client.get(paths.deliveries);
		assert.equal(response.status, 200);
		return DeliveryList.parse(await json(response)).deliveries;
	}
	async function orgs() {
		const response = await client.get(paths.orgs);
		assert.equal(response.status, 200);
		return OrgList.parse(await json(response)).orgs;
	}
	const beforeDeliveries = await deliveries();
	const beforeOrgs = await orgs();

	await rejected(
		await client.post(paths.orgDeliveries(defaultOrgId), { title: nul }),
	);
	await rejected(
		await client.post(paths.orgDeliveries(defaultOrgId), {
			title: "Visible",
			brief: nul,
		}),
	);
	await rejected(await client.post(paths.deliveries, { title: nul }));
	await rejected(await client.post(paths.orgs, { name: nul }));
	await rejected(await client.post(paths.machines, { name: nul }));
	assert.deepEqual(await deliveries(), beforeDeliveries);
	assert.deepEqual(await orgs(), beforeOrgs);
	assert.equal(
		MachineList.parse(await json(await client.get(paths.machines))).machines
			.length,
		0,
	);

	const created = await client.post(paths.orgDeliveries(defaultOrgId), {
		title: "Visible title",
	});
	assert.equal(created.status, 201);
	const deliveryId = DeliveryList.parse(
		await json(await client.get(paths.deliveries)),
	).deliveries[0]?.id;
	assert.ok(deliveryId !== undefined);

	const { token } = await invite(client, deliveryId, "nul@example.com");
	await rejected(
		await client.post(paths.signupWithInvite(token), {
			displayName: nul,
			password,
		}),
	);
	const users = UserList.parse(await json(await client.get(paths.users)));
	assert.equal(
		users.users.some((user) => user.email === "nul@example.com"),
		false,
	);

	await rejected(
		await client.post(paths.createImageUpload(deliveryId), {
			name: nul,
			mediaType: "image/png",
			bytes: 8,
		}),
	);
});
