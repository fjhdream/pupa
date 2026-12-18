import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../../packages/contract/src/errors.ts";
import { Handle } from "../../packages/contract/src/events.ts";
import { newId } from "../../packages/contract/src/ids.ts";
import { defaultClaudePermissions } from "../../packages/contract/src/permissions.ts";
import { paths, webApi } from "../../packages/contract/src/web-api.ts";
import { sandboxUnavailableHint } from "./modules/rooms/agent-readiness.ts";
import {
	createDelivery,
	expectError,
	json,
	setUpAdmin,
	startPupa,
} from "./testing.ts";

test("a server that cannot wake sandboxes refuses sandbox agents and blocks mentions of one it already has", async (t) => {
	const pupa = await startPupa();
	const { store } = pupa;
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);

	await expectError(
		await ana.client.post(paths.agents(delivery.id), {
			handle: "cloud",
			displayName: "Cloud",
			model: "claude-haiku-5-5",
			host: { kind: "sandbox" },
		}),
		403,
		"forbidden",
	);

	const createdAt = new Date().toISOString();
	const machine = {
		id: newId.machine(),
		ownerId: ana.user.id,
		name: "云端沙箱",
		createdAt,
	};
	await store.insertSandboxMachine(machine, "hash_placeholder");
	const agentId = newId.member();
	await pupa.rooms.withRoom(delivery.id, (room) =>
		room.append([
			{
				kind: "member.joined",
				member: {
					id: agentId,
					kind: "agent",
					handle: Handle.parse("cloud"),
					displayName: "Cloud",
					agent: {
						runner: "claude-code",
						model: "claude-haiku-5-5",
						permissions: defaultClaudePermissions,
						host: {
							kind: "machine",
							machineId: machine.id,
							machineName: machine.name,
							sandbox: true,
						},
					},
				},
			},
		]),
	);

	const readiness = webApi.agentReadiness.reply.parse(
		await json(await ana.client.get(paths.agentReadiness(delivery.id))),
	);
	assert.deepEqual(readiness, {
		blocked: [
			{
				memberId: agentId,
				state: "offline",
				machineName: "云端沙箱",
				runner: "claude-code",
				hint: sandboxUnavailableHint,
			},
		],
	});

	const mention = await ana.client.post(paths.messages(delivery.id), {
		body: "@cloud 帮我看看",
	});
	assert.equal(mention.status, 409);
	const refused = ApiError.parse(await json(mention));
	assert.equal(refused.error.code, "program_not_ready");
	assert.equal(refused.error.message, sandboxUnavailableHint);
	const events = await store.eventsAfter(delivery.id, 0);
	assert.deepEqual(
		events.filter((event) => event.kind.startsWith("run.")),
		[],
	);
});
