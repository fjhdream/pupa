import assert from "node:assert/strict";
import { test } from "node:test";
import type { TimelineEvent } from "../../packages/contract/src/events.ts";
import { newId } from "../../packages/contract/src/ids.ts";
import { defaultClaudePermissions } from "../../packages/contract/src/permissions.ts";
import { paths } from "../../packages/contract/src/web-api.ts";
import {
	createDelivery,
	expectError,
	readEvents,
	setUpAdmin,
	startPupa,
} from "./testing.ts";

const agentOf = (events: readonly TimelineEvent[], handle: string) => {
	const joined = events.find(
		(event) =>
			event.kind === "member.joined" &&
			event.member.kind === "agent" &&
			event.member.handle === handle,
	);
	assert.ok(joined?.kind === "member.joined");
	assert.equal(joined.member.kind, "agent");
	if (joined.member.kind !== "agent") return;
	return joined.member.agent;
};

test("adding an agent stores today's flags when permissions are omitted", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);

	const response = await ana.client.post(paths.agents(delivery.id), {
		handle: "claude",
		displayName: "Claude",
		model: "claude-haiku-5-5",
		host: { kind: "server" },
	});
	assert.equal(response.status, 201);

	const events = await readEvents(ana.client, delivery.id, (seen) =>
		seen.some(
			(event) =>
				event.kind === "member.joined" && event.member.kind === "agent",
		),
	);
	const claude = agentOf(events, "claude");
	assert.ok(claude?.workspace);
	assert.deepEqual(claude, {
		runner: "claude-code",
		model: "claude-haiku-5-5",
		host: { kind: "server" },
		permissions: defaultClaudePermissions,
		thinking: {
			runner: "claude-code",
			effort: "medium",
			ultracode: false,
		},
		workspace: {
			id: claude.workspace.id,
			backing: { kind: "remote-desk" },
			syncMode: "auto",
		},
	});
});

test("a chosen permission mode is stored, and loosening needs the acknowledgement", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const machine = {
		kind: "machine" as const,
		machineId: newId.machine(),
		acceptsRoomCommands: true as const,
	};

	const planned = await ana.client.post(paths.agents(delivery.id), {
		handle: "planner",
		displayName: "Planner",
		runner: "claude-code",
		model: "claude-haiku-5-5",
		host: { kind: "server" },
		permissions: { permissionMode: "plan" },
	});
	assert.equal(planned.status, 201);

	await expectError(
		await ana.client.post(paths.agents(delivery.id), {
			handle: "loose",
			displayName: "Loose",
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
			permissions: { permissionMode: "bypassPermissions" },
		}),
		400,
		"invalid_request",
	);
	const confirmed = await ana.client.post(paths.agents(delivery.id), {
		handle: "loose",
		displayName: "Loose",
		runner: "claude-code",
		model: "claude-haiku-5-5",
		host: { kind: "server" },
		permissions: { permissionMode: "bypassPermissions" },
		acceptsRisk: true,
	});
	assert.equal(confirmed.status, 201);

	await expectError(
		await ana.client.post(paths.agents(delivery.id), {
			handle: "hosty",
			displayName: "Hosty",
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
			permissions: { permissionPrompts: "host" },
		}),
		400,
		"invalid_request",
	);
	await expectError(
		await ana.client.post(paths.agents(delivery.id), {
			handle: "asking",
			displayName: "Asking",
			runner: "codex",
			model: "gpt-6.2-sol",
			host: machine,
			permissions: { askForApproval: "on-request" },
		}),
		400,
		"invalid_request",
	);
	await expectError(
		await ana.client.post(paths.agents(delivery.id), {
			handle: "paths",
			displayName: "Paths",
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
			permissions: { allowRead: ["datasets"] },
		}),
		400,
		"invalid_request",
	);
	await expectError(
		await ana.client.post(paths.agents(delivery.id), {
			handle: "envy",
			displayName: "Envy",
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
			permissions: { allowEnv: ["NODE_OPTIONS"] },
		}),
		400,
		"invalid_request",
	);
	await expectError(
		await ana.client.post(paths.agents(delivery.id), {
			handle: "database",
			displayName: "Database",
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
			permissions: { allowEnv: ["DATABASE_URL"] },
		}),
		400,
		"invalid_request",
	);
	await expectError(
		await ana.client.post(paths.agents(delivery.id), {
			handle: "reads",
			displayName: "Reads",
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
			permissions: { allowRead: ["/opt/datasets"] },
		}),
		400,
		"invalid_request",
	);
	await expectError(
		await ana.client.post(paths.agents(delivery.id), {
			handle: "domains",
			displayName: "Domains",
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
			permissions: { allowDomains: ["registry.example.com"] },
		}),
		400,
		"invalid_request",
	);
	await expectError(
		await ana.client.post(paths.agents(delivery.id), {
			handle: "home",
			displayName: "Home",
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
			permissions: { allowRead: ["~/"] },
		}),
		400,
		"invalid_request",
	);
	await expectError(
		await ana.client.post(paths.agents(delivery.id), {
			handle: "database",
			displayName: "Database",
			runner: "claude-code",
			model: "claude-haiku-5-5",
			host: { kind: "server" },
			permissions: { allowEnv: ["DATABASE_URL"] },
			acceptsRisk: true,
		}),
		400,
		"invalid_request",
	);

	const events = await readEvents(ana.client, delivery.id, (seen) =>
		seen.some(
			(event) =>
				event.kind === "member.joined" &&
				event.member.kind === "agent" &&
				event.member.handle === "loose",
		),
	);
	const planner = agentOf(events, "planner");
	const loose = agentOf(events, "loose");
	assert.equal(planner?.runner, "claude-code");
	if (planner?.runner === "claude-code") {
		assert.deepEqual(planner.permissions, {
			...defaultClaudePermissions,
			permissionMode: "plan",
		});
	}
	assert.equal(loose?.runner, "claude-code");
	if (loose?.runner === "claude-code") {
		assert.equal(loose.permissions.permissionMode, "bypassPermissions");
	}
	assert.equal(
		events.some(
			(event) =>
				event.kind === "member.joined" &&
				event.member.kind === "agent" &&
				(event.member.handle === "hosty" ||
					event.member.handle === "asking" ||
					event.member.handle === "paths" ||
					event.member.handle === "envy" ||
					event.member.handle === "reads" ||
					event.member.handle === "domains" ||
					event.member.handle === "home"),
		),
		false,
	);
});
