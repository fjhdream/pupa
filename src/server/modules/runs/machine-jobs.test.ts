import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type ContextPatch,
	emptyContext,
	type SharedContext,
} from "../../../../packages/contract/src/context.ts";
import type { AgentMember } from "../../../../packages/contract/src/events.ts";
import { newId, type RunId } from "../../../../packages/contract/src/ids.ts";
import type { MessageImage } from "../../../../packages/contract/src/images.ts";
import type { MachineJob } from "../../../../packages/contract/src/machine-api.ts";
import { readyReport } from "../../../../packages/contract/src/programs.ts";
import type { Thinking } from "../../../../packages/contract/src/thinking.ts";
import { version } from "../../../../packages/contract/src/version.ts";
import { MountName } from "../../../../packages/contract/src/workspaces.ts";
import {
	createLegacyStreamSpy,
	type Gateway,
	gateScope,
	interrupted,
	type Mention,
	machineName,
	once,
	openGateway,
	pullContract,
	running,
	type Scene,
	type Staged,
	streamContract,
} from "../../gateway-testing.ts";
import { at } from "../../run-queue-testing.ts";

const idle: Scene = { ...running, status: "finished" };
const beforeFiles = "2.1.0";

async function pull({ coordinator }: Gateway, staged: Staged, freeSlots = 1) {
	const pulled = await coordinator.pullMachineJobs(
		staged.machineId,
		machineName,
		{ connectionId: staged.sessions.first, freeSlots, waitMs: 0 },
	);
	assert.ok(pulled);
	return pulled.jobs;
}

async function jobFor(
	gateway: Gateway,
	staged: Staged,
	mention: Mention,
): Promise<MachineJob> {
	const runId = await gateway.queueRun(staged.machineId, mention);
	const [job, ...others] = await pull(gateway, staged);
	assert.equal(job?.runId, runId);
	assert.deepEqual(others, []);
	return job;
}

test("a job asks for the program, the permissions and the thinking of its agent", async (t) => {
	const gateway = await openGateway(t);
	const staged = await gateway.stage(idle);
	const claude: Thinking = {
		runner: "claude-code",
		effort: "high",
		ultracode: true,
	};
	const codex: Thinking = {
		runner: "codex",
		modelReasoningEffort: "low",
		serviceTier: "fast",
	};
	const antigravity: Thinking = { runner: "antigravity", effort: "max" };
	const cursor: Thinking = {
		runner: "cursor",
		reasoningEffort: "high",
		fast: true,
	};
	const agents = [
		{
			runner: "claude-code",
			model: "claude-opus-5-5",
			permissions: {
				permissionMode: "plan",
				permissionPrompts: "none",
				allowRead: ["~/notes"],
				allowDomains: ["example.com"],
				allowEnv: ["NPM_TOKEN"],
			},
		},
		{
			runner: "codex",
			model: "gpt-6.1-sol",
			permissions: { askForApproval: "never", sandbox: "read-only" },
		},
		{
			runner: "cursor",
			model: "composer-2.5",
			permissions: { sandbox: "disabled", force: true },
		},
		{
			runner: "antigravity",
			model: "gemini-4-neon",
			permissions: { mode: "accept-edits", dangerouslySkipPermissions: true },
		},
	] as const;
	const thinkings: Array<Thinking | undefined> = [
		undefined,
		claude,
		codex,
		antigravity,
		cursor,
	];
	for (const agent of agents) {
		for (const thinking of thinkings) {
			const job = await jobFor(gateway, staged, {
				agent: agent as Partial<AgentMember["agent"]>,
				run: { thinking },
			});
			// Cursor has no thinking that a person can set yet.
			const applies =
				thinking?.runner === agent.runner && agent.runner !== "cursor";
			assert.deepEqual(job.agent, applies ? { ...agent, thinking } : agent);
		}
	}
});

test("a job names the workspace of its agent, and moves files as the message asks", async (t) => {
	const gateway = await openGateway(t);
	const staged = await gateway.stage(idle);
	const mounted = {
		kind: "host-mount",
		mountName: MountName.parse("pupa"),
	} as const;
	const desk = { kind: "remote-desk" } as const;
	const both = { pullBeforeRun: true, pushAfterRun: true };
	const neither = { pullBeforeRun: false, pushAfterRun: false };
	const pulls = { pull: true, push: false };
	const pushes = { pull: false, push: true };
	const rows = [
		["auto", undefined, both],
		["manual", undefined, neither],
		["auto", pushes, { pullBeforeRun: false, pushAfterRun: true }],
		["manual", pulls, { pullBeforeRun: true, pushAfterRun: false }],
		["auto", { pull: false }, { pullBeforeRun: false, pushAfterRun: true }],
		["manual", { push: true }, { pullBeforeRun: false, pushAfterRun: true }],
	] as const;
	for (const [syncMode, sync, moves] of rows) {
		for (const backing of [desk, mounted]) {
			const [id, agentId] = [newId.workspace(), newId.member()];
			const mention: Mention = {
				agentId,
				agent: { workspace: { id, backing, syncMode } },
				run: { sync },
			};
			const job = await jobFor(gateway, staged, mention);
			assert.deepEqual(job.workspace, {
				id,
				backing,
				syncMode,
				...moves,
				remoteRevision: 0,
				artifacts: [],
			});
		}
	}

	const agentId = newId.member();
	const first = await jobFor(gateway, staged, { agentId });
	const { id, ...settings } = first.workspace;
	assert.deepEqual(settings, {
		backing: desk,
		syncMode: "auto",
		...both,
		remoteRevision: 0,
		artifacts: [],
	});
	await gateway.store.commitWorkspaceManifest({
		id,
		expectedRevision: 0,
		files: [],
		syncedAt: at(0),
	});
	await gateway.store.updateWorkspacePolicy({
		id,
		syncMode: "manual",
		updatedAt: at(0),
	});
	await gateway.coordinator.finishMachineRun(staged.machineId, first.runId, {
		kind: "replied",
		reply: "Done.",
		epoch: 1,
	});
	const next = await jobFor(gateway, staged, { agentId });
	assert.deepEqual(next.workspace, {
		id,
		...settings,
		syncMode: "manual",
		...neither,
		remoteRevision: 1,
	});
});

test("a machine gets files with a message only if its version can take them", async (t) => {
	const gateway = await openGateway(t);
	const chart = {
		name: "chart.png",
		mediaType: "image/png",
		bytes: 5,
	} as const;
	const paper = {
		name: "paper.pdf",
		mediaType: "application/pdf",
		bytes: 5,
	} as const;
	const gemini = {
		runner: "antigravity",
		model: "gemini-4-neon",
	} as Partial<AgentMember["agent"]>;
	const refused = ["failed: agent"];
	const taken = ["run.started"];

	const rows: Array<
		[string, Array<Omit<MessageImage, "id">>, Mention["agent"], string[]]
	> = [
		[beforeFiles, [], undefined, taken],
		[beforeFiles, [chart], undefined, taken],
		[beforeFiles, [paper], undefined, refused],
		[beforeFiles, [chart, paper], undefined, refused],
		[beforeFiles, [chart], gemini, refused],
		[beforeFiles, [], gemini, taken],
		[pullContract, [chart, paper], undefined, taken],
		[pullContract, [chart], gemini, taken],
	];
	for (const [contract, files, agent, story] of rows) {
		for (const isLate of [false, true]) {
			const staged = await gateway.stage({ ...idle, contract });
			const images = files.map((file) => ({ ...file, id: newId.image() }));
			let runId: RunId | undefined;
			async function mention() {
				runId = await gateway.queueRun(staged.machineId, {
					agent,
					message: { images },
				});
			}
			if (!isLate) await mention();
			// The pull has looked at the waiting runs when the late one comes.
			const jobs = await gateScope.run(
				isLate ? { afterStore: { durableRunsOfMachine: once(mention) } } : {},
				() => pull(gateway, staged),
			);
			assert.ok(runId);
			assert.deepEqual(
				{ contract, files, isLate, story: await gateway.storyOf(runId) },
				{ contract, files, isLate, story },
			);
			assert.deepEqual(
				jobs.map((job) => job.images),
				story === refused ? [] : [images.length > 0 ? images : undefined],
			);
		}
	}
});

test("a pull gets as many jobs as fit in one answer, oldest first", async (t) => {
	const gateway = await openGateway(t);
	const staged = await gateway.stage(idle);
	// Every job tells what was said in the room.
	async function say(characters: number) {
		await gateway.rooms.withRoom(gateway.deliveryId, async (room) => {
			const [author] = room.state().members;
			assert.ok(author);
			const body = "x".repeat(characters);
			const message = { id: newId.message(), authorId: author.id, body };
			await room.append([
				{ kind: "message.posted", message: { ...message, mentions: [] } },
			]);
		});
	}
	for (const [more, answers] of [
		[2_700_000, [3, 1]],
		[100_000, [2, 2]],
		// One that is too long goes alone.
		[5_600_000, [1, 1, 1, 1]],
	] as const) {
		await say(more);
		const runIds: RunId[] = [];
		for (let count = 0; count < 4; count += 1) {
			runIds.push(await gateway.queueRun(staged.machineId));
		}
		const got: MachineJob[][] = [];
		while (got.flat().length < runIds.length) {
			got.push(await pull(gateway, staged, 8));
			assert.notEqual(got.at(-1)?.length, 0);
		}
		assert.deepEqual(
			got.map(({ length }) => length),
			answers,
		);
		assert.deepEqual(
			got.flat().map(({ runId }) => runId),
			runIds,
		);
	}
});

test("a pull passes over runs that cannot start and gets the ones behind them", async (t) => {
	const gateway = await openGateway(t);
	const { store, rooms, deliveryId, storyOf } = gateway;
	// It has started over once already, though the room was never told.
	const staged = await gateway.stage({
		...running,
		status: "waiting",
		lease: null,
		grace: 5,
		dispatched: false,
		rerun: true,
		restarted: true,
	});
	const first = await gateway.queueRun(staged.machineId);
	const ended = await gateway.queueRun(staged.machineId);
	const orphan = await gateway.queueRun(staged.machineId, {
		hasTrigger: false,
	});
	const last = await gateway.queueRun(staged.machineId);
	const outcome = { kind: "cancelled" } as const;
	await rooms.withRoom(deliveryId, (room) =>
		room.append([{ kind: "run.finished", runId: ended, outcome }]),
	);

	const jobs = await pull(gateway, staged, 2);
	assert.deepEqual(
		jobs.map(({ runId }) => runId),
		[first, last],
	);
	const restarted = await staged.changes();
	assert.deepEqual(restarted.story, ["failed: machine-disconnected"]);
	assert.deepEqual(await storyOf(ended), ["cancelled"]);
	assert.deepEqual(await storyOf(orphan), ["failed: agent"]);
	for (const runId of [staged.runId, ended, orphan]) {
		assert.equal((await store.durableRun(runId))?.status, "finished");
	}
});

test("a run that is being prepared stays with its machine, however long that takes", async (t) => {
	const gateway = await openGateway(t);
	const { store, pass } = gateway;
	const staged = await gateway.stage(idle);
	const { coordinator: sweeper } = await gateway.startAnother();
	const runId = await gateway.queueRun(staged.machineId);
	const behind = await gateway.queueRun(staged.machineId);
	const [job] = await interrupted(
		"in the room",
		async () => {
			for (let seconds = 0; seconds < 12; seconds += 1.5) {
				await pass(1.5, 1);
				await sweeper.reconcileOnce();
			}
			assert.equal(await sweeper.isMachineOnline(staged.machineId), true);
		},
		() => pull(gateway, staged),
	);
	assert.equal(job?.runId, runId);
	assert.deepEqual(await gateway.storyOf(runId), ["run.started"]);
	assert.deepEqual(await gateway.storyOf(behind), []);
	const run = await store.durableRun(runId);
	assert.deepEqual(
		{ status: run?.status, epoch: run?.leaseEpoch, until: run?.leaseExpiresAt },
		{ status: "leased", epoch: 1, until: at(12 + 4.5) },
	);
});

test("a run that is still being prepared goes to the session that came meanwhile", async (t) => {
	const gateway = await openGateway(t);
	const { pass } = gateway;
	const staged = await gateway.stage(idle);
	const { machineId, sessions } = staged;
	const { coordinator: other } = await gateway.startAnother();
	const runId = await gateway.queueRun(machineId);
	let taken: RunId[] | undefined;
	const jobs = await interrupted(
		"in the room",
		async () => {
			await other.heartbeatMachine(machineId, {
				connectionId: sessions.second,
				register: true,
				programs: readyReport(),
				runs: [],
			});
			for (let seconds = 0; seconds < 6; seconds += 1.5) {
				await pass(1.5, 1);
				await other.reconcileOnce();
			}
			const pulled = await other.pullMachineJobs(machineId, machineName, {
				connectionId: sessions.second,
				freeSlots: 1,
				waitMs: 0,
			});
			taken = pulled?.jobs.map((job) => job.runId);
		},
		() => pull(gateway, staged),
	);
	assert.deepEqual(taken, [runId]);
	assert.deepEqual(jobs, []);
});

test("a run says it has seen what its machine was told last", async (t) => {
	const gateway = await openGateway(t);
	const { store, coordinator, rooms, deliveryId, quiet } = gateway;
	const goal = "A newer goal";
	const news: SharedContext = {
		goal,
		constraints: ["No new dependency"],
		decisions: ["Postgres stays"],
		openQuestions: ["Who reviews it?"],
		focus: "The queue",
		summary: "Half of it is done.",
	};
	const patches: ContextPatch[] = [
		...(["goal", "focus", "summary"] as const).map((field) => {
			return { op: "set", field, value: news[field] } as const;
		}),
		...(["constraints", "decisions", "openQuestions"] as const).map((field) => {
			return { op: "set-list", field, value: news[field] } as const;
		}),
	];
	for (const isClaimLate of [false, true]) {
		const { runId, machineId, sessions } = await gateway.stage({
			...running,
			status: "waiting",
			lease: null,
			grace: 5,
			seen: -5,
			machineGrace: 5,
			connected: "second",
			contract: streamContract,
			dispatched: false,
			rerun: true,
		});
		const { connection, events } = createLegacyStreamSpy();
		await coordinator.connectLegacyStream(
			machineId,
			machineName,
			sessions.second,
			connection,
			version(streamContract),
		);
		await rooms.withRoom(deliveryId, async (room) => {
			const author = room.state().members.find(({ kind }) => kind === "human");
			assert.ok(author);
			await room.append([
				{ kind: "context.patched", authorId: author.id, patches },
			]);
		});
		const claim = once(() =>
			coordinator.claimLegacyHeld(machineId, sessions.second, [
				{ runId, phase: "alive" },
			]),
		);
		await gateScope.run(
			isClaimLate ? { afterStore: { claimMachineRuns: claim } } : {},
			() =>
				coordinator.reportLegacyPrograms(
					machineId,
					sessions.second,
					readyReport(),
				),
		);
		await quiet();
		const job = events.find((event) => event.kind === "job")?.job;
		const run = await store.durableRun(runId);
		const isTold = `${job?.systemPrompt}${job?.prompt}`.includes(goal);
		if (!isClaimLate) {
			assert.ok(isTold);
			assert.equal(run?.fullRestarts, 1);
		}
		assert.deepEqual(
			{ isClaimLate, seen: run?.seenContext },
			{ isClaimLate, seen: isTold ? news : emptyContext },
		);
	}
});
