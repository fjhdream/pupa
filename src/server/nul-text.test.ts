import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../../packages/contract/src/errors.ts";
import { newId } from "../../packages/contract/src/ids.ts";
import {
	CreatedMachine,
	DeliveryList,
	MachineList,
	OrgList,
	OrgMemberList,
	paths,
} from "../../packages/contract/src/web-api.ts";
import { type DeliveryRecord, defaultOrgId } from "./store.ts";
import { openPostgresStore } from "./store-postgres.ts";
import { InvalidStoredTextError } from "./stored-text.ts";
import { createTestDatabase } from "./test-postgres.ts";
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
	const { client, orgId } = await setUpAdmin(pupa.app);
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

	await rejected(await client.post(paths.orgDeliveries(orgId), { title: nul }));
	await rejected(
		await client.post(paths.orgDeliveries(orgId), {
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

	const created = await client.post(paths.orgDeliveries(orgId), {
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
	const members = OrgMemberList.parse(
		await json(await client.get(paths.orgMembers(orgId))),
	);
	assert.equal(
		members.members.some((member) => member.email === "nul@example.com"),
		false,
	);

	await rejected(
		await client.post(paths.createImageUpload(deliveryId), {
			name: nul,
			mediaType: "image/png",
			bytes: 8,
		}),
	);

	const machine = await client.post(paths.machines, { name: "Desk" });
	assert.equal(machine.status, 201);
	const desk = CreatedMachine.parse(await json(machine)).machine;
	await rejected(
		await client.post(paths.machineTailscaleBinding(desk.id), {
			mode: "manual",
			stableId: nul,
		}),
	);
});

test("the store rejects a NUL title before PostgreSQL stores it", async () => {
	const store = await openPostgresStore(await createTestDatabase());
	const id = newId.delivery();
	const delivery: DeliveryRecord = {
		id,
		title: nul,
		brief: "",
		ownerId: newId.member(),
		createdAt: new Date().toISOString(),
		orgId: defaultOrgId,
	};
	try {
		await assert.rejects(store.insertDelivery(delivery), (error: unknown) => {
			assert.ok(error instanceof InvalidStoredTextError);
			assert.match(error.message, /NUL/);
			return true;
		});
		assert.equal(await store.delivery(id), undefined);
	} finally {
		await store.close();
	}
});
