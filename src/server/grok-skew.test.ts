import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { newId } from "../../packages/contract/src/ids.ts";
import {
	type MachineEvent,
	MachinePullResponse,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import {
	contractHeader,
	contractVersion,
	version,
} from "../../packages/contract/src/version.ts";
import {
	AgentReadinessList,
	MachineList,
	paths,
} from "../../packages/contract/src/web-api.ts";
import {
	createMachineHub,
	MachineNotReadyError,
} from "./modules/runs/machines.ts";
import {
	addAgent,
	createDelivery,
	createMachine,
	expectError,
	finishedRuns,
	json,
	openReadyMachine,
	outcomeOf,
	queuedRunIds,
	readEvents,
	say,
	setUpAdmin,
	startPupa,
} from "./testing.ts";

test("older 2.0.0 pull machines are not advertised as Grok-ready and cannot add or run Grok agents", async (t) => {
	const pupa = await startPupa({ limits: { disconnectGraceMs: 5_000 } });
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const { machine, token } = await createMachine(ana.client, "旧笔记本");

	const sendHeartbeat = (
		connectionId: ReturnType<typeof newId.machineConnection>,
		contract: string,
		options: { includeBodyVersion?: boolean; register?: boolean } = {},
	) =>
		pupa.app.request(machinePaths.heartbeat, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				[contractHeader]: contract,
			},
			body: JSON.stringify({
				connectionId,
				register: options.register ?? true,
				...(options.includeBodyVersion === false
					? {}
					: { contractVersion: contract }),
				programs: readyReport(),
				runs: [],
			}),
		});

	// 1. Connect as a 2.0.0 Cursor-era machine (header-only contract version too).
	const oldConn = newId.machineConnection();
	const oldHb = await sendHeartbeat(oldConn, "2.0.0", {
		includeBodyVersion: false,
	});
	assert.equal(oldHb.status, 200);

	const listedOld = MachineList.parse(
		await json(await ana.client.get(paths.machines)),
	).machines.find((entry) => entry.id === machine.id);
	assert.ok(listedOld);
	assert.equal(listedOld.online, true);
	assert.equal(listedOld.programs["claude-code"].state, "ready");
	assert.equal(listedOld.programs.codex.state, "ready");
	assert.equal(listedOld.programs.antigravity.state, "ready");
	assert.equal(listedOld.programs.cursor.state, "not-ready");
	if (listedOld.programs.cursor.state === "not-ready") {
		assert.equal(listedOld.programs.cursor.problem, "machine-outdated");
	}

	const onMachine = {
		kind: "machine" as const,
		machineId: machine.id,
		acceptsRoomCommands: true as const,
	};
	// Adding a Grok CLI agent on a 2.0.0 machine must be refused, while Codex works.
	await expectError(
		await ana.client.post(paths.agents(delivery.id), {
			handle: "grok",
			displayName: "Grok",
			runner: "cursor",
			model: "grok-4.7",
			host: onMachine,
		}),
		409,
		"program_not_ready",
	);
	await addAgent(ana.client, delivery.id, "codex", onMachine, {
		runner: "codex",
		model: "gpt-6.2-sol",
	});

	// 2. Upgrade the machine to 2.1.0 so Grok CLI becomes ready and an agent can be added.
	const upgradedConn = newId.machineConnection();
	assert.equal(
		(await sendHeartbeat(upgradedConn, contractVersion.machine)).status,
		200,
	);
	const listedUpgraded = MachineList.parse(
		await json(await ana.client.get(paths.machines)),
	).machines.find((entry) => entry.id === machine.id);
	assert.equal(listedUpgraded?.programs.cursor.state, "ready");

	const grokMemberId = await addAgent(
		ana.client,
		delivery.id,
		"grok",
		onMachine,
		{
			runner: "cursor",
			model: "grok-4.7",
			displayName: "Grok",
		},
	);

	// 3. Queue a run while the machine is on 2.1.0, then reconnect as 2.0.0 before pulling.
	await say(ana.client, delivery.id, "@grok 查一下版本");
	const downgradeConn = newId.machineConnection();
	assert.equal((await sendHeartbeat(downgradeConn, "2.0.0")).status, 200);

	// Readiness and new mentions must now block the existing cursor agent.
	const readiness = AgentReadinessList.parse(
		await json(await ana.client.get(paths.agentReadiness(delivery.id))),
	);
	const blockedGrok = readiness.blocked.find(
		(entry) => entry.memberId === grokMemberId,
	);
	assert.ok(blockedGrok);
	assert.equal(blockedGrok.state, "not-ready");
	assert.equal(blockedGrok.problem, "machine-outdated");

	await expectError(
		await ana.client.post(paths.messages(delivery.id), {
			body: "@grok 再试一次",
		}),
		409,
		"program_not_ready",
	);

	// Pulling from the 2.0.0 machine must NEVER dispatch the queued cursor run;
	// instead it settles as machine-not-ready with problem machine-outdated.
	const pullRes = await pupa.app.request(machinePaths.pull, {
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			[contractHeader]: "2.0.0",
		},
		body: JSON.stringify({
			connectionId: downgradeConn,
			freeSlots: 4,
			waitMs: 0,
		}),
	});
	assert.equal(pullRes.status, 200);
	const pulled = MachinePullResponse.parse(await json(pullRes));
	assert.deepEqual(pulled.jobs, []);

	const events = await readEvents(ana.client, delivery.id, finishedRuns(1));
	const runId = queuedRunIds(events)[0];
	const outcome = outcomeOf(events, runId);
	assert.equal(outcome?.kind, "failed");
	if (outcome?.kind === "failed") {
		assert.equal(outcome.failure.reason, "machine-not-ready");
		if (outcome.failure.reason === "machine-not-ready") {
			assert.equal(outcome.failure.problem, "machine-outdated");
		}
	}

	// 4. After upgrading back to 2.1.0, mentions and job dispatch succeed again.
	const recoveredConn = newId.machineConnection();
	assert.equal(
		(await sendHeartbeat(recoveredConn, contractVersion.machine)).status,
		200,
	);
	await say(ana.client, delivery.id, "@grok 现在可以跑了");
	const okPullRes = await pupa.app.request(machinePaths.pull, {
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			[contractHeader]: contractVersion.machine,
		},
		body: JSON.stringify({
			connectionId: recoveredConn,
			freeSlots: 4,
			waitMs: 0,
		}),
	});
	assert.equal(okPullRes.status, 200);
	const okPulled = MachinePullResponse.parse(await json(okPullRes));
	assert.equal(okPulled.jobs.length, 1);
	assert.equal(okPulled.jobs[0]?.agent.runner, "cursor");
});

test("older 2.0.0 legacy SSE machines are also gated out of Grok CLI", async (t) => {
	const pupa = await startPupa();
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const { machine, token } = await createMachine(ana.client, "旧流电脑");
	const close = await openReadyMachine(pupa.app, token, { contract: "2.0.0" });
	t.after(close);

	const listed = MachineList.parse(
		await json(await ana.client.get(paths.machines)),
	).machines.find((entry) => entry.id === machine.id);
	assert.equal(listed?.programs.cursor.state, "not-ready");
	if (listed?.programs.cursor.state === "not-ready") {
		assert.equal(listed.programs.cursor.problem, "machine-outdated");
	}
	await expectError(
		await ana.client.post(paths.agents(delivery.id), {
			handle: "grok",
			displayName: "Grok",
			runner: "cursor",
			model: "grok-4.7",
			host: {
				kind: "machine",
				machineId: machine.id,
				acceptsRoomCommands: true,
			},
		}),
		409,
		"program_not_ready",
	);
});

test("MachineHub gates cursor dispatch behind machine contract 2.1.0", async () => {
	const hub = createMachineHub();
	const machineId = newId.machine();
	const sent: MachineEvent[] = [];
	const connection = {
		send: (event: MachineEvent) => sent.push(event),
		close: () => {},
		abort: () => {},
	};
	const job = {
		runId: newId.run(),
		prompt: "@grok hi",
		systemPrompt: "sys",
		workspace: {
			id: newId.workspace(),
			backing: { kind: "remote-desk" as const },
			syncMode: "auto" as const,
			pullBeforeRun: false,
			pushAfterRun: false,
			remoteRevision: 0,
			artifacts: [],
		},
		agent: {
			runner: "cursor" as const,
			model: "grok-4.7" as const,
			permissions: { sandbox: "enabled" as const, force: false },
		},
	};
	const sink = { record: async () => {}, ended: Promise.resolve() };
	const host = {
		kind: "machine" as const,
		machineId,
		machineName: "笔记本",
	};

	const oldId = newId.machineConnection();
	hub.connect(machineId, oldId, connection, version("2.0.0"));
	hub.reportPrograms(machineId, oldId, readyReport());
	assert.equal(hub.status(machineId).programs.cursor.state, "not-ready");
	await assert.rejects(
		hub.dispatch(host, job, sink, new AbortController().signal),
		(error: unknown) =>
			error instanceof MachineNotReadyError &&
			error.blocked.problem === "machine-outdated",
	);
	assert.equal(sent.length, 0);

	const newIdConn = newId.machineConnection();
	hub.connect(machineId, newIdConn, connection, version("2.1.0"));
	hub.reportPrograms(machineId, newIdConn, readyReport());
	assert.equal(hub.status(machineId).programs.cursor.state, "ready");
	const pending = hub.dispatch(host, job, sink, new AbortController().signal);
	await sleep(20);
	assert.equal(
		sent.some((event) => event.kind === "job" && event.job.runId === job.runId),
		true,
	);
	await hub.finish(machineId, job.runId, { kind: "replied", reply: "ok" });
	assert.deepEqual(await pending, { reply: "ok" });
});
