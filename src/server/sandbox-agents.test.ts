import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ApiError } from "../../packages/contract/src/errors.ts";
import { Handle } from "../../packages/contract/src/events.ts";
import type { DeliveryId, MemberId } from "../../packages/contract/src/ids.ts";
import { newId } from "../../packages/contract/src/ids.ts";
import { defaultClaudePermissions } from "../../packages/contract/src/permissions.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import {
	type AgentReadinessList,
	OrgList,
	paths,
	WorkspaceSyncResponse,
	webApi,
} from "../../packages/contract/src/web-api.ts";
import {
	refuseOnServer,
	sandboxPlatform,
} from "../machine/machine-test-helpers.ts";
import type { AgentRunner } from "../runtime/runner.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import type { Limits } from "./app.ts";
import { sandboxUnavailableHint } from "./modules/rooms/agent-readiness.ts";
import {
	createFakeSandboxDriver,
	type FakeSandbox,
	type FakeSandboxDriver,
} from "./modules/sandboxes/index.ts";
import {
	addAgent,
	type Client,
	createDelivery,
	expectError,
	finishedRuns,
	inviteToJoin,
	json,
	listen,
	outcomeOf,
	queuedRunIds,
	readEvents,
	say,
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
	const refusal = await ana.client.post(paths.agents(delivery.id), {
		handle: "cloud",
		displayName: "Cloud",
		model: "claude-haiku-5-5",
		host: { kind: "sandbox" },
	});
	assert.equal(
		ApiError.parse(await json(refusal)).error.message,
		"This server cannot start cloud sandboxes until its administrator sets them up.",
	);
	const { orgs } = OrgList.parse(await json(await ana.client.get(paths.orgs)));
	assert.deepEqual(
		orgs.map((org) => org.sandboxAgents),
		[false],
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

const reply = "云端沙箱里的回复。";
// Long enough to connect on a busy computer. The program checks whether it is
// idle when a pull ends, so a shorter time would not make it exit sooner.
const soonIdleMs = 2_000;

async function sandboxRoom(
	t: TestContext,
	{
		runner = createScriptedRunner({ reply }),
		idleExitMs = 60_000,
		limits = {},
		driver,
		intercept,
		probe,
	}: {
		runner?: AgentRunner;
		idleExitMs?: number;
		limits?: Partial<Limits>;
		driver?: FakeSandboxDriver;
		intercept?: (request: Request) => Response | undefined;
		probe?: Parameters<typeof sandboxPlatform>[0]["probe"];
	} = {},
) {
	let url = "";
	const platform = sandboxPlatform({
		url: () => url,
		runner,
		idleExitMs,
		...(probe === undefined ? {} : { probe }),
	});
	const pupa = await startPupa({
		runner: refuseOnServer,
		sandboxDriver: driver ?? platform.driver,
		limits: {
			disconnectGraceMs: 4_000,
			sandboxWakeMs: 20_000,
			sandboxSweepMs: 50,
			sandboxSettleMs: 500,
			...limits,
		},
	});
	const server = await listen(pupa.app, (request) => intercept?.(request));
	url = server.url;
	t.after(async () => {
		await platform.stop();
		server.close();
		await pupa.close();
	});
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const used = driver ?? platform.driver;
	function sandboxes() {
		return [...used.sandboxes.values()];
	}
	return { pupa, server, ana, delivery, driver: used, sandboxes };
}

async function readinessOf(client: Client, room: { id: DeliveryId }) {
	return webApi.agentReadiness.reply.parse(
		await json(await client.get(paths.agentReadiness(room.id))),
	);
}

function standing(readiness: AgentReadinessList, memberId: MemberId) {
	if (readiness.blocked.some((agent) => agent.memberId === memberId)) {
		return "blocked";
	}
	return (
		readiness.resting?.find((agent) => agent.memberId === memberId)?.state ??
		"awake"
	);
}

async function until<T>(
	read: () => Promise<T>,
	done: (value: T) => boolean,
	what: string,
	ms = 15_000,
) {
	const deadline = Date.now() + ms;
	for (;;) {
		const value = await read();
		if (done(value)) return value;
		assert.ok(Date.now() < deadline, `timed out waiting until ${what}`);
		await sleep(20);
	}
}

function oneSandbox(sandboxes: () => FakeSandbox[]) {
	const [sandbox, ...others] = sandboxes();
	assert.ok(sandbox);
	assert.deepEqual(others, []);
	return sandbox;
}

// A server that waits longer than usual for a program to connect asks again and
// finds it running, so only the starts say how often the sandbox was woken.
function startsOf(sandbox: FakeSandbox) {
	return sandbox.launches.filter((outcome) => outcome === "started").length;
}

test("an owner adds an agent in a cloud sandbox, and the room sees it preparing, then awake, then asleep", async (t) => {
	const { ana, delivery, driver, sandboxes } = await sandboxRoom(t, {
		idleExitMs: 1_000,
		limits: { disconnectGraceMs: 2_000 },
	});
	const { orgs } = OrgList.parse(await json(await ana.client.get(paths.orgs)));
	assert.deepEqual(
		orgs.map((org) => org.sandboxAgents),
		[true],
	);
	const held = driver.hold("launch");

	const cloud = await addAgent(ana.client, delivery.id, "cloud", {
		kind: "sandbox",
	});

	await held.reached;
	assert.equal(
		standing(await readinessOf(ana.client, delivery), cloud),
		"preparing",
	);
	held.release();
	await until(
		() => readinessOf(ana.client, delivery),
		(readiness) => standing(readiness, cloud) === "awake",
		"the program connects",
	);
	await until(
		() => readinessOf(ana.client, delivery),
		(readiness) => standing(readiness, cloud) === "asleep",
		"the program exits idle and the sandbox sleeps",
	);
	assert.deepEqual(oneSandbox(sandboxes).launches, ["started"]);
});

test("a member who is not an owner or admin cannot add an agent in a cloud sandbox", async (t) => {
	const { pupa, ana, delivery, sandboxes } = await sandboxRoom(t);
	const bo = await inviteToJoin(pupa.app, ana.client, delivery.id, {
		email: "bo@example.com",
		displayName: "Bo",
	});

	const refused = await bo.client.post(paths.agents(delivery.id), {
		handle: "cloud",
		displayName: "Cloud",
		model: "claude-haiku-5-5",
		host: { kind: "sandbox" },
	});

	assert.equal(refused.status, 403);
	assert.equal(
		ApiError.parse(await json(refused)).error.message,
		"Only an administrator can add an agent that runs in a cloud sandbox.",
	);
	assert.deepEqual(sandboxes(), []);
});

async function asleep(
	client: Client,
	delivery: { id: DeliveryId },
	memberId: MemberId,
) {
	await until(
		() => readinessOf(client, delivery),
		(readiness) => standing(readiness, memberId) === "asleep",
		"the sandbox sleeps",
	);
}

test("mentions while the sandbox sleeps wait, wake it once, and get their replies", async (t) => {
	const { ana, delivery, driver, sandboxes } = await sandboxRoom(t, {
		idleExitMs: soonIdleMs,
	});
	const cloud = await addAgent(ana.client, delivery.id, "cloud", {
		kind: "sandbox",
	});
	await asleep(ana.client, delivery, cloud);

	const held = driver.hold("launch");
	await say(ana.client, delivery.id, "@cloud 第一件事");
	await say(ana.client, delivery.id, "@cloud 第二件事");
	await held.reached;
	held.release();
	const events = await readEvents(ana.client, delivery.id, finishedRuns(2));

	assert.ok(events.some((event) => event.kind === "run.waiting"));
	assert.deepEqual(
		queuedRunIds(events).map((runId) => outcomeOf(events, runId)?.kind),
		["succeeded", "succeeded"],
	);
	assert.equal(
		events.filter(
			(event) =>
				event.kind === "message.posted" && event.message.body === reply,
		).length,
		2,
	);
	assert.equal(startsOf(oneSandbox(sandboxes)), 2);
});

test("a pull asked of a sleeping sandbox wakes it, and the sync completes", async (t) => {
	const { pupa, ana, delivery, sandboxes } = await sandboxRoom(t, {
		idleExitMs: soonIdleMs,
	});
	const cloud = await addAgent(ana.client, delivery.id, "cloud", {
		kind: "sandbox",
	});
	await asleep(ana.client, delivery, cloud);
	const workspace = await pupa.store.workspaceByMember(delivery.id, cloud);
	assert.ok(workspace);

	const asked = await ana.client.post(
		paths.syncWorkspace(delivery.id, workspace.id),
		{ direction: "pull" },
	);
	assert.equal(asked.status, 202);
	const { syncId } = WorkspaceSyncResponse.parse(await json(asked));
	const settled = await until(
		() => pupa.store.workspaceSync(syncId),
		(sync) => sync?.status === "completed" || sync?.status === "failed",
		"the sync settles",
	);

	assert.equal(settled?.status, "completed");
	assert.equal(startsOf(oneSandbox(sandboxes)), 2);
});

test("a mention just after the program exits idle, while the machine still looks online, gets a reply", async (t) => {
	const { ana, delivery, sandboxes } = await sandboxRoom(t, {
		idleExitMs: soonIdleMs,
		limits: { disconnectGraceMs: 6_000 },
	});
	const cloud = await addAgent(ana.client, delivery.id, "cloud", {
		kind: "sandbox",
	});
	await until(
		async () => sandboxes()[0],
		(sandbox) => sandbox?.launches.length === 1 && !sandbox.running,
		"the program exits idle",
	);
	assert.equal(
		standing(await readinessOf(ana.client, delivery), cloud),
		"awake",
		"the machine still looks online",
	);

	await say(ana.client, delivery.id, "@cloud 还在吗");
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

	assert.equal(outcomeOf(events, queuedRunIds(events)[0])?.kind, "succeeded");
	assert.equal(startsOf(oneSandbox(sandboxes)), 2);
});

test("a mention waits in line while a connected sandbox has not reported its programs yet", async (t) => {
	const probing = Promise.withResolvers<void>();
	const report = Promise.withResolvers<void>();
	t.after(() => report.resolve());
	const { ana, delivery } = await sandboxRoom(t, {
		probe: async () => {
			probing.resolve();
			await report.promise;
			return readyReport();
		},
	});
	const cloud = await addAgent(ana.client, delivery.id, "cloud", {
		kind: "sandbox",
	});
	await probing.promise;
	assert.equal(
		standing(await readinessOf(ana.client, delivery), cloud),
		"preparing",
	);

	await say(ana.client, delivery.id, "@cloud 在吗");
	report.resolve();
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

	assert.equal(outcomeOf(events, queuedRunIds(events)[0])?.kind, "succeeded");
	assert.equal(
		standing(await readinessOf(ana.client, delivery), cloud),
		"awake",
	);
});

test("a run in flight goes on when the server launches its sandbox again", async (t) => {
	const finish = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	let cutOff = false;
	const { server, ana, delivery, sandboxes } = await sandboxRoom(t, {
		runner: async () => {
			started.resolve();
			await finish.promise;
			return { reply };
		},
		intercept: (request) =>
			cutOff && new URL(request.url).pathname.startsWith("/api/machine/")
				? new Response(null, { status: 503 })
				: undefined,
	});
	await addAgent(ana.client, delivery.id, "cloud", { kind: "sandbox" });
	await say(ana.client, delivery.id, "@cloud 慢慢做");
	await started.promise;

	cutOff = true;
	server.dropConnections();
	await until(
		async () => oneSandbox(sandboxes),
		(sandbox) => sandbox.launches.includes("already-running"),
		"the server launches the sandbox again",
	);
	cutOff = false;
	finish.resolve();
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

	assert.equal(outcomeOf(events, queuedRunIds(events)[0])?.kind, "succeeded");
	assert.equal(oneSandbox(sandboxes).launches[0], "started");
	assert.ok(
		oneSandbox(sandboxes)
			.launches.slice(1)
			.every((outcome) => outcome === "already-running"),
	);
});

test("a sandbox whose program never connects fails the run when the wake budget runs out", async (t) => {
	const silent = createFakeSandboxDriver({
		startMachine: ({ signal }) =>
			new Promise((resolve) =>
				signal.addEventListener("abort", () => resolve(), { once: true }),
			),
	});
	const { ana, delivery } = await sandboxRoom(t, {
		driver: silent,
		limits: { sandboxWakeMs: 1_500 },
	});
	t.after(() => {
		for (const ref of silent.sandboxes.keys()) {
			silent.vanish(ref);
		}
	});
	await addAgent(ana.client, delivery.id, "cloud", { kind: "sandbox" });

	await say(ana.client, delivery.id, "@cloud 在吗");
	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));

	assert.deepEqual(outcomeOf(events, queuedRunIds(events)[0]), {
		kind: "failed",
		failure: { reason: "machine-offline", machineName: "云端沙箱" },
	});
});
