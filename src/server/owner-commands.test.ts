import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { Hono } from "hono";
import type { TimelineEvent } from "../../packages/contract/src/events.ts";
import type {
	DeliveryId,
	OwnerCommandId,
	RunId,
} from "../../packages/contract/src/ids.ts";
import { newId } from "../../packages/contract/src/ids.ts";
import {
	type MachineJob,
	type MachineToken,
	machineApi,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import type { OwnerCommand } from "../../packages/contract/src/owner-commands.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import { pathOf } from "../../packages/contract/src/route.ts";
import {
	contractHeader,
	contractVersion,
} from "../../packages/contract/src/version.ts";
import { paths } from "../../packages/contract/src/web-api.ts";
import { createOwnerCommands } from "./owner-command-runs.ts";
import {
	addAgent,
	type Client,
	cancel,
	createDelivery,
	createMachine,
	eventually,
	expectError,
	inviteToJoin,
	json,
	openReadyMachine,
	quietLog,
	say,
	setUpAdmin,
	startPupa,
} from "./testing.ts";

type Pupa = Awaited<ReturnType<typeof startPupa>>;

// A machine program that asks when the test tells it to.
function machineAt(
	app: Hono,
	token: MachineToken,
	contract: string = contractVersion.machine,
) {
	const connectionId = newId.machineConnection();
	function post(path: string, body: unknown, signal?: AbortSignal) {
		return app.request(path, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				[contractHeader]: contract,
			},
			body: JSON.stringify(body),
			...(signal === undefined ? {} : { signal }),
		});
	}
	function pullWaiting(waitMs: number, signal?: AbortSignal) {
		return post(
			machinePaths.pull,
			{ connectionId, freeSlots: 4, waitMs },
			signal,
		);
	}
	async function pull(): Promise<MachineJob[]> {
		const response = await pullWaiting(0);
		assert.equal(response.status, 200);
		return machineApi.pull.reply.parse(await json(response)).jobs;
	}
	return {
		register: async () => {
			const response = await post(machinePaths.heartbeat, {
				connectionId,
				register: true,
				contractVersion: contract,
				programs: readyReport(),
			});
			assert.equal(response.status, 200);
		},
		pull,
		nextJob: async () => {
			let job: MachineJob | undefined;
			await eventually(async () => {
				[job] = await pull();
				return job !== undefined;
			}, "the machine is given a job");
			assert.ok(job?.epoch);
			return { ...job, epoch: job.epoch };
		},
		ask: (
			job: { runId: RunId; epoch?: number | undefined },
			command: OwnerCommand,
		) =>
			post(pathOf(machineApi.command, { runId: job.runId }), {
				command,
				epoch: job.epoch,
			}),
		finish: async (
			job: { runId: RunId; epoch: number },
			result: object = { kind: "replied", reply: "做完了。" },
		) => {
			const response = await post(machinePaths.result(job.runId), {
				...result,
				epoch: job.epoch,
			});
			assert.equal(response.status, 204);
		},
		// Hanging up on a waiting pull is how a machine goes away.
		leave: async () => {
			const hangUp = new AbortController();
			const waiting = pullWaiting(20_000, hangUp.signal);
			setTimeout(() => hangUp.abort(), 50);
			await waiting;
		},
	};
}

type Laptop = ReturnType<typeof machineAt>;

async function answerOf(response: Response | Promise<Response>) {
	const settled = await response;
	assert.equal(settled.status, 200);
	return machineApi.command.reply.parse(await json(settled)).answer;
}

function push(overrides: Partial<OwnerCommand> = {}): OwnerCommand {
	return {
		id: newId.ownerCommand(),
		command: "git push -u origin feat/hello",
		reason: "把分支推上去，好开 PR",
		...overrides,
	};
}

const crashed = {
	kind: "failed",
	failure: { reason: "agent", detail: "claude exited with code 1" },
};

async function roomWithLaptop(
	t: TestContext,
	{
		ownerCommandHoldMs = 600_000,
		disconnectGraceMs = 20_000,
		contract,
	}: {
		ownerCommandHoldMs?: number;
		disconnectGraceMs?: number;
		contract?: string;
	} = {},
) {
	const limits = { disconnectGraceMs, ownerCommandHoldMs };
	const pupa = await startPupa({ limits });
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const { id } = await createDelivery(ana.client);
	const { machine, token } = await createMachine(ana.client);
	const laptop = machineAt(pupa.app, token, contract);
	await laptop.register();
	const agentId = await addAgent(ana.client, id, "claude", {
		kind: "machine",
		machineId: machine.id,
		acceptsRoomCommands: true,
	});
	return { pupa, limits, ana, id, machine, token, laptop, agentId };
}

function decide(
	client: Client,
	id: DeliveryId,
	commandId: OwnerCommandId,
	allowed: boolean,
) {
	return client.post(paths.decideCommand(id, commandId), { allowed });
}

async function allow(
	client: Client,
	id: DeliveryId,
	commandId: OwnerCommandId,
) {
	const response = await decide(client, id, commandId, true);
	assert.equal(response.status, 204);
}

function ofKind<Kind extends TimelineEvent["kind"]>(
	events: readonly TimelineEvent[],
	kind: Kind,
) {
	return events.filter(
		(event): event is Extract<TimelineEvent, { kind: Kind }> =>
			event.kind === kind,
	);
}

async function eventsOf({ store }: Pupa, id: DeliveryId) {
	return store.eventsAfter(id, 0);
}

async function continuationsOf(pupa: Pupa, id: DeliveryId) {
	return ofKind(await eventsOf(pupa, id), "run.queued").flatMap(({ run }) =>
		run.continues === undefined ? [] : [run],
	);
}

// The run asked, nobody answered, and it finished without the command.
async function parkedCommand(
	client: Client,
	id: DeliveryId,
	laptop: Laptop,
): Promise<OwnerCommand> {
	await say(client, id, "@claude 改完开个 PR");
	const job = await laptop.nextJob();
	const command = push();
	assert.equal(await answerOf(laptop.ask(job, command)), "waiting");
	await laptop.finish(job, { kind: "replied", reply: "还差 git push。" });
	return command;
}

test("a yes while the run waits lets exactly that request through", async (t) => {
	const { pupa, ana, id, laptop, agentId } = await roomWithLaptop(t);
	await say(ana.client, id, "@claude 改完开个 PR");
	const job = await laptop.nextJob();
	assert.equal(job.ownerCommands, true);
	const command = push({ cwd: "repo" });

	assert.equal(await answerOf(laptop.ask(job, command)), "waiting");
	assert.equal(await answerOf(laptop.ask(job, command)), "waiting");
	const asked = ofKind(await eventsOf(pupa, id), "command.requested");
	assert.equal(asked.length, 1);
	assert.deepEqual(asked[0]?.command, command);
	const members = ofKind(await eventsOf(pupa, id), "member.joined");
	const owner = members.find(({ member }) => member.kind === "human");
	assert.equal(asked[0]?.ownerId, owner?.member.id);

	await allow(ana.client, id, command.id);
	assert.equal(await answerOf(laptop.ask(job, command)), "allowed");
	assert.equal(await answerOf(laptop.ask(job, command)), "allowed");
	assert.equal(
		await answerOf(laptop.ask(job, { ...command, command: "rm -rf ." })),
		"refused",
	);
	assert.equal(await answerOf(laptop.ask(job, push())), "waiting");
	assert.ok(agentId);

	// The run used the yes, so nothing is owed when it ends badly.
	await laptop.finish(job, crashed);
	await pupa.coordinator.reconcileOnce();
	assert.deepEqual(await continuationsOf(pupa, id), []);

	const log = JSON.stringify(pupa.logged);
	assert.match(log, /command\.requested/);
	assert.match(log, /command\.decided/);
	assert.doesNotMatch(log, /git push|推上去|rm -rf/);
});

test("a no is the answer, and it starts nothing", async (t) => {
	const { pupa, ana, id, laptop } = await roomWithLaptop(t);
	await say(ana.client, id, "@claude 改完开个 PR");
	const job = await laptop.nextJob();
	const command = push();
	await laptop.ask(job, command);
	assert.equal((await decide(ana.client, id, command.id, false)).status, 204);
	assert.equal(await answerOf(laptop.ask(job, command)), "refused");

	await laptop.finish(job);
	const late = await parkedCommand(ana.client, id, laptop);
	assert.equal((await decide(ana.client, id, late.id, false)).status, 204);
	assert.deepEqual(await continuationsOf(pupa, id), []);
});

test("an absent owner costs one hold, and the requests stay open", async (t) => {
	const { pupa, ana, id, laptop } = await roomWithLaptop(t, {
		ownerCommandHoldMs: 0,
	});
	await say(ana.client, id, "@claude 改完开个 PR");
	const job = await laptop.nextJob();
	const first = push();
	assert.equal(await answerOf(laptop.ask(job, first)), "waiting");
	assert.equal(await answerOf(laptop.ask(job, first)), "parked");
	assert.equal(await answerOf(laptop.ask(job, first)), "parked");
	const second = push({ command: "gh pr create --fill" });
	assert.equal(await answerOf(laptop.ask(job, second)), "parked");
	assert.deepEqual(
		ofKind(await eventsOf(pupa, id), "command.parked").map(
			({ commandId }) => commandId,
		),
		[first.id, second.id],
	);
});

test("only the owner of the computer answers, and the first answer stands", async (t) => {
	const { pupa, ana, id, laptop } = await roomWithLaptop(t);
	const bo = await inviteToJoin(pupa.app, ana.client, id, {
		email: "bo@example.com",
		displayName: "Bo",
	});
	await say(ana.client, id, "@claude 改完开个 PR");
	const job = await laptop.nextJob();
	const command = push();
	await laptop.ask(job, command);

	await expectError(
		await decide(bo.client, id, command.id, true),
		403,
		"forbidden",
	);
	await expectError(
		await decide(ana.client, id, newId.ownerCommand(), true),
		404,
		"not_found",
	);
	assert.equal(await answerOf(laptop.ask(job, command)), "waiting");

	await allow(ana.client, id, command.id);
	await allow(ana.client, id, command.id);
	await expectError(
		await decide(ana.client, id, command.id, false),
		409,
		"invalid_request",
	);
	await expectError(
		await decide(bo.client, id, command.id, true),
		403,
		"forbidden",
	);
	assert.equal(ofKind(await eventsOf(pupa, id), "command.decided").length, 1);
});

test("a yes racing a no leaves one answer", async (t) => {
	const { pupa, ana, id, laptop } = await roomWithLaptop(t);
	const command = await parkedCommand(ana.client, id, laptop);
	const answers = await Promise.all(
		[true, false, true, false].map((allowed) =>
			decide(ana.client, id, command.id, allowed),
		),
	);
	assert.deepEqual(
		answers.map(({ status }) => status).sort(),
		[204, 204, 409, 409],
	);
	const [decided, ...more] = ofKind(
		await eventsOf(pupa, id),
		"command.decided",
	);
	assert.deepEqual(more, []);
	assert.equal(
		(await continuationsOf(pupa, id)).length,
		decided?.allowed === true ? 1 : 0,
	);
});

test("a late yes starts one run behind the asking run, and it runs the command once", async (t) => {
	const { pupa, ana, id, laptop, agentId } = await roomWithLaptop(t, {
		ownerCommandHoldMs: 0,
	});
	const sync = { pull: true, push: false };
	const posted = await ana.client.post(paths.messages(id), {
		body: "@claude 改完开个 PR",
		sync,
	});
	assert.equal(posted.status, 201);
	const job = await laptop.nextJob();
	const command = push({ cwd: "repo" });
	await laptop.ask(job, command);
	assert.equal(await answerOf(laptop.ask(job, command)), "parked");
	await allow(ana.client, id, command.id);

	const [queued, ...more] = await continuationsOf(pupa, id);
	assert.deepEqual(more, []);
	const [original] = ofKind(await eventsOf(pupa, id), "run.queued");
	assert.partialDeepStrictEqual(queued, {
		agentId,
		triggerMessageId: original?.run.triggerMessageId,
		sync,
		continues: command.id,
	});
	// The yes now belongs to the new run. The first request asking again must
	// not run the command a second time.
	assert.equal(await answerOf(laptop.ask(job, command)), "parked");
	assert.deepEqual(await laptop.pull(), []);

	await laptop.finish(job);
	const next = await laptop.nextJob();
	assert.equal(next.runId, queued?.id);
	assert.match(next.prompt, /Ana Lima \(@ana-lima\)/);
	assert.match(next.prompt, /run_as_owner/);
	assert.ok(
		next.prompt.includes(
			JSON.stringify({
				command: command.command,
				reason: command.reason,
				cwd: command.cwd,
			}),
		),
	);

	const elsewhere = push({ cwd: "other" });
	assert.equal(await answerOf(laptop.ask(next, elsewhere)), "waiting");
	const again = push({ cwd: "repo" });
	assert.equal(await answerOf(laptop.ask(next, again)), "allowed");
	assert.equal(await answerOf(laptop.ask(next, again)), "allowed");
	assert.notEqual(
		await answerOf(laptop.ask(next, push({ cwd: "repo" }))),
		"allowed",
	);
	assert.deepEqual(
		ofKind(await eventsOf(pupa, id), "command.claimed").map(
			({ commandId, runId, claimId }) => ({ commandId, runId, claimId }),
		),
		[{ commandId: command.id, runId: next.runId, claimId: again.id }],
	);
});

test("a late yes waits for a computer that is away, across a restart, and starts one run", async (t) => {
	const { pupa, limits, ana, id, laptop, token } = await roomWithLaptop(t);
	const command = await parkedCommand(ana.client, id, laptop);
	await laptop.leave();
	await allow(ana.client, id, command.id);
	await pupa.coordinator.reconcileOnce();
	assert.deepEqual(await continuationsOf(pupa, id), []);
	await pupa.close();

	const servers = await Promise.all(
		[0, 1].map(() => startPupa({ limits, databaseUrl: pupa.databaseUrl })),
	);
	t.after(() => Promise.all(servers.map((server) => server.close())));
	const [first, second] = servers;
	assert.ok(first && second);
	assert.deepEqual(await continuationsOf(first, id), []);

	await Promise.all(
		[first, first, second, second].map((server) =>
			machineAt(server.app, token).register(),
		),
	);
	const runs = await continuationsOf(first, id);
	assert.deepEqual(
		runs.map((run) => run.continues),
		[command.id],
	);
	await Promise.all(
		servers.map((server) => server.coordinator.reconcileOnce()),
	);

	const back = machineAt(second.app, token);
	await back.register();
	assert.equal((await back.nextJob()).runId, runs[0]?.id);
	assert.equal((await continuationsOf(second, id)).length, 1);
});

test("a yes the run could not use because its computer went away starts one run", async (t) => {
	for (const back of ["before the run fails", "after the run failed"]) {
		const { pupa, ana, id, laptop, token } = await roomWithLaptop(t, {
			disconnectGraceMs: 600,
		});
		await say(ana.client, id, "@claude 改完开个 PR");
		const job = await laptop.nextJob();
		const command = push();
		assert.equal(await answerOf(laptop.ask(job, command)), "waiting");
		await laptop.leave();
		await allow(ana.client, id, command.id);
		assert.deepEqual(await continuationsOf(pupa, id), [], back);

		async function failed() {
			await eventually(async () => {
				await pupa.coordinator.reconcileOnce();
				const ended = ofKind(await eventsOf(pupa, id), "run.finished");
				return ended.some(({ runId }) => runId === job.runId);
			}, "the asking run fails");
		}
		const restarted = machineAt(pupa.app, token);
		if (back === "after the run failed") await failed();
		await restarted.register();
		await failed();
		await pupa.coordinator.reconcileOnce();

		const runs = await continuationsOf(pupa, id);
		assert.deepEqual(
			runs.map((run) => run.continues),
			[command.id],
			back,
		);
		const next = await restarted.nextJob();
		assert.equal(next.runId, runs[0]?.id);
		assert.equal(await answerOf(restarted.ask(next, push())), "allowed");
		assert.notEqual(await answerOf(restarted.ask(next, push())), "allowed");
	}
});

test("two servers that both read an owed run start it once", async (t) => {
	const { pupa, limits, ana, id, machine, laptop } = await roomWithLaptop(t);
	const second = await startPupa({ limits, databaseUrl: pupa.databaseUrl });
	t.after(() => second.close());
	const command = await parkedCommand(ana.client, id, laptop);
	await laptop.leave();
	await allow(ana.client, id, command.id);

	const bothRead = Promise.withResolvers<void>();
	const owed = {
		commandId: command.id,
		deliveryId: id,
		machineId: machine.id,
		createdAt: new Date().toISOString(),
	};
	let readers = 0;
	await Promise.all(
		[pupa, second].map(({ store, rooms }) =>
			createOwnerCommands({
				store: {
					...store,
					owedCommandRuns: async () => {
						readers += 1;
						if (readers === 2) bothRead.resolve();
						await bothRead.promise;
						return [owed];
					},
				},
				rooms,
				log: quietLog,
				holdMs: 0,
				isMachineOnline: async () => true,
				now: Date.now,
			}).queueOwed(),
		),
	);
	assert.equal((await continuationsOf(pupa, id)).length, 1);
});

test("a computer that comes back without registering still gets its owed run", async (t) => {
	const { pupa, ana, id, laptop, token } = await roomWithLaptop(t);
	const command = await parkedCommand(ana.client, id, laptop);
	await laptop.leave();
	await allow(ana.client, id, command.id);
	t.after(await openReadyMachine(pupa.app, token));
	await pupa.coordinator.reconcileOnce();
	assert.equal((await continuationsOf(pupa, id)).length, 1);
});

test("stopping the run closes its request", async (t) => {
	const { ana, id, laptop } = await roomWithLaptop(t);
	await say(ana.client, id, "@claude 改完开个 PR");
	const job = await laptop.nextJob();
	const command = push();
	await laptop.ask(job, command);
	await cancel(ana.client, id, job.runId);
	await laptop.pull();
	await expectError(await laptop.ask(job, command), 404, "not_found");
	await expectError(
		await decide(ana.client, id, command.id, true),
		409,
		"invalid_request",
	);
});

test("a request is taken only from the machine that holds the run's lease", async (t) => {
	const { pupa, ana, id, laptop } = await roomWithLaptop(t);
	const other = await createMachine(ana.client, "desktop");
	const desktop = machineAt(pupa.app, other.token);
	await desktop.register();
	await say(ana.client, id, "@claude 改完开个 PR");
	const [waiting] = ofKind(await eventsOf(pupa, id), "run.queued");
	assert.ok(waiting);
	await expectError(
		await laptop.ask({ runId: waiting.run.id, epoch: 1 }, push()),
		404,
		"not_found",
	);
	const job = await laptop.nextJob();
	for (const response of [
		await desktop.ask(job, push()),
		await laptop.ask({ ...job, epoch: job.epoch + 1 }, push()),
		await laptop.ask({ runId: job.runId }, push()),
		await laptop.ask({ ...job, runId: newId.run() }, push()),
	]) {
		await expectError(response, 404, "not_found");
	}
	await laptop.finish(job);
	await expectError(await laptop.ask(job, push()), 404, "not_found");
	assert.deepEqual(ofKind(await eventsOf(pupa, id), "command.requested"), []);
});

test("a cloud sandbox has nobody to ask", async (t) => {
	const { pupa, ana, id, laptop, machine } = await roomWithLaptop(t);
	await say(ana.client, id, "@claude 改完开个 PR");
	const { runId, epoch } = await laptop.nextJob();
	const record = await pupa.store.machine(machine.id);
	assert.ok(record);
	assert.equal(
		await pupa.coordinator.askOwner({ ...record, sandbox: true }, runId, {
			command: push(),
			epoch,
		}),
		"refused",
	);
	assert.deepEqual(ofKind(await eventsOf(pupa, id), "command.requested"), []);
});

test("a revoked computer takes no yes", async (t) => {
	const { pupa, ana, id, laptop, machine } = await roomWithLaptop(t);
	const bo = await inviteToJoin(pupa.app, ana.client, id, {
		email: "bo@example.com",
		displayName: "Bo",
	});
	const command = await parkedCommand(ana.client, id, laptop);
	assert.equal(
		(await ana.client.delete(paths.machine(machine.id))).status,
		204,
	);
	await expectError(
		await decide(bo.client, id, command.id, true),
		403,
		"forbidden",
	);
	await expectError(
		await decide(ana.client, id, command.id, true),
		409,
		"program_not_ready",
	);
	// The owner can still close the request.
	assert.equal((await decide(ana.client, id, command.id, false)).status, 204);
	await expectError(
		await decide(ana.client, id, command.id, true),
		409,
		"invalid_request",
	);
});

test("retrying a continuing run keeps an unused yes and drops a used one", async (t) => {
	const { pupa, ana, id, laptop } = await roomWithLaptop(t);
	const command = await parkedCommand(ana.client, id, laptop);
	await allow(ana.client, id, command.id);
	const first = await laptop.nextJob();
	await laptop.finish(first, crashed);

	async function retry(runId: RunId) {
		const response = await ana.client.post(paths.retryRun(id, runId));
		assert.equal(response.status, 202);
	}
	await Promise.all([retry(first.runId), retry(first.runId)]);
	const second = await laptop.nextJob();
	assert.deepEqual(
		(await continuationsOf(pupa, id)).map((run) => run.id),
		[first.runId, second.runId],
	);
	assert.equal(await answerOf(laptop.ask(second, push())), "allowed");
	await laptop.finish(second, crashed);

	await retry(second.runId);
	const third = await laptop.nextJob();
	assert.equal((await continuationsOf(pupa, id)).length, 2);
	assert.doesNotMatch(third.prompt, /run_as_owner/);
	assert.equal(await answerOf(laptop.ask(third, push())), "waiting");
});

test("a machine program without the tool is not told to use it", async (t) => {
	const { ana, id, laptop } = await roomWithLaptop(t, { contract: "2.5.0" });
	await say(ana.client, id, "@claude 看一下");
	assert.equal((await laptop.nextJob()).ownerCommands, undefined);
});

test("commits a run left on the computer are kept with the run", async (t) => {
	const { pupa, ana, id, laptop } = await roomWithLaptop(t);
	const unpushed = [{ path: "repo", branch: "feat/hello", commits: 2 }];
	for (const reply of ["改完了。", ""]) {
		await say(ana.client, id, "@claude 改完提交");
		await laptop.finish(await laptop.nextJob(), {
			kind: "replied",
			reply,
			unpushed,
		});
	}
	assert.deepEqual(
		ofKind(await eventsOf(pupa, id), "run.finished").map((event) => [
			event.outcome.kind,
			event.unpushed,
		]),
		[
			["succeeded", unpushed],
			["failed", unpushed],
		],
	);
});

function setAutoApprove(
	client: Client,
	machineId: Parameters<typeof paths.machineAutoApprove>[0],
	enabled: boolean,
) {
	return client.post(paths.machineAutoApprove(machineId), { enabled });
}

test("with auto-approve on, the owner's computer runs requests without a click", async (t) => {
	const { pupa, ana, id, machine, laptop } = await roomWithLaptop(t);
	const bo = await inviteToJoin(pupa.app, ana.client, id, {
		email: "bo@example.com",
		displayName: "Bo",
	});
	// Only the owner may turn it on, and only on a computer that is theirs.
	await expectError(
		await setAutoApprove(bo.client, machine.id, true),
		404,
		"not_found",
	);
	await expectError(
		await setAutoApprove(ana.client, newId.machine(), true),
		404,
		"not_found",
	);

	await say(ana.client, id, "@claude 改完开个 PR");
	const job = await laptop.nextJob();
	const waiting = push();
	assert.equal(await answerOf(laptop.ask(job, waiting)), "waiting");

	assert.equal(
		(await setAutoApprove(ana.client, machine.id, true)).status,
		204,
	);
	const listed = await json(await ana.client.get(paths.machines));
	assert.partialDeepStrictEqual(listed, {
		machines: [{ id: machine.id, autoApprove: true }],
	});
	// The request the run stood still for goes through, and so does a new one.
	assert.equal(await answerOf(laptop.ask(job, waiting)), "allowed");
	const fresh = push({ command: "gh pr create --fill" });
	assert.equal(await answerOf(laptop.ask(job, fresh)), "allowed");
	assert.equal(await answerOf(laptop.ask(job, fresh)), "allowed");
	const decided = ofKind(await eventsOf(pupa, id), "command.decided");
	assert.deepEqual(
		decided.map(({ commandId, allowed, auto }) => ({
			commandId,
			allowed,
			auto,
		})),
		[
			{ commandId: waiting.id, allowed: true, auto: true },
			{ commandId: fresh.id, allowed: true, auto: true },
		],
	);
	assert.equal(ofKind(await eventsOf(pupa, id), "command.claimed").length, 2);

	// Turned off, the next request waits for the owner again.
	assert.equal(
		(await setAutoApprove(ana.client, machine.id, false)).status,
		204,
	);
	assert.equal(await answerOf(laptop.ask(job, push())), "waiting");
	await laptop.finish(job);
	await pupa.coordinator.reconcileOnce();
	assert.deepEqual(await continuationsOf(pupa, id), []);
});

test("switching auto-approve off wins over a request that read it before", async (t) => {
	const { pupa, ana, id, machine, laptop } = await roomWithLaptop(t);
	assert.equal(
		(await setAutoApprove(ana.client, machine.id, true)).status,
		204,
	);
	// What the request read when it came in.
	const stale = await pupa.store.machine(machine.id);
	assert.ok(stale);
	assert.equal(stale.autoApprove, true);
	await say(ana.client, id, "@claude 改完开个 PR");
	const job = await laptop.nextJob();

	const read = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	let gated = true;
	const commands = createOwnerCommands({
		store: {
			...pupa.store,
			machineAutoApprove: async (machineId) => {
				const enabled = await pupa.store.machineAutoApprove(machineId);
				if (gated) {
					gated = false;
					read.resolve();
					await resume.promise;
				}
				return enabled;
			},
		},
		rooms: pupa.rooms,
		log: quietLog,
		holdMs: 600_000,
		isMachineOnline: async () => true,
		now: Date.now,
	});
	const first = push();
	const asking = commands.ask(stale, job.runId, {
		command: first,
		epoch: job.epoch,
	});
	await read.promise;
	// The switch-off waits for the request that already read the switch.
	let switchedOff = false;
	const switching = setAutoApprove(ana.client, machine.id, false).then(
		(response) => {
			switchedOff = true;
			return response;
		},
	);
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(switchedOff, false);
	resume.resolve();
	assert.equal(await asking, "allowed");
	assert.equal((await switching).status, 204);

	// Once the switch-off is saved, an old copy of the machine cannot allow.
	assert.equal(
		await commands.ask(stale, job.runId, { command: push(), epoch: job.epoch }),
		"waiting",
	);
	const decided = ofKind(await eventsOf(pupa, id), "command.decided");
	assert.deepEqual(
		decided.map(({ commandId }) => commandId),
		[first.id],
	);
});
