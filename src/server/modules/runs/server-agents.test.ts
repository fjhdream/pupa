import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { RunStep } from "../../../../packages/contract/src/events.ts";
import { type CheckId, newId } from "../../../../packages/contract/src/ids.ts";
import type { MessageImage } from "../../../../packages/contract/src/images.ts";
import { defaultClaudePermissions } from "../../../../packages/contract/src/permissions.ts";
import { workspaceOfMember } from "../../../../packages/contract/src/room.ts";
import type { Thinking } from "../../../../packages/contract/src/thinking.ts";
import type {
	MessageSyncOverride,
	SyncMode,
	WorkspaceSyncDirective,
} from "../../../../packages/contract/src/workspaces.ts";
import type { AgentRunner, RunRequest } from "../../../runtime/runner.ts";
import { RunnerFailedError } from "../../../runtime/runner-failure.ts";
import {
	type GateHooks,
	type Gateway,
	gateScope,
	type Mention,
	once,
	openGateway,
	type ServerOptions,
} from "../../gateway-testing.ts";
import { at } from "../../run-queue-testing.ts";
import { sha256OfBytes } from "../images/index.ts";
import {
	serverWorkspaceRoot,
	workspaceUpdatedEvent,
} from "../workspaces/index.ts";

const steps: RunStep[] = [
	{ kind: "note", text: "Reading" },
	{ kind: "tool", callId: "1", tool: "Bash", summary: "ls" },
];

async function replies() {
	return { reply: "Done." };
}

async function breaks(): Promise<never> {
	throw new Error("The disk is full.");
}

// Each run gets the work that is set when its agent is asked.
async function openAgents(
	t: Parameters<typeof openGateway>[0],
	options: ServerOptions = {},
) {
	const asked: RunRequest[] = [];
	const agents: { work: AgentRunner } = { work: replies };
	const gateway = await openGateway(t, {
		...options,
		serverRunner: (request, emit) => {
			asked.push(request);
			return agents.work(request, emit);
		},
	});
	return { ...gateway, gateway, asked, agents };
}

function untilStopped({ signal }: RunRequest) {
	return new Promise<never>((_, reject) => {
		signal.addEventListener("abort", () => reject(new Error("Stopped.")));
	});
}

async function openRun({ store }: Gateway) {
	const [run] = await store.unfinishedDurableRuns();
	assert.ok(run);
	return run;
}

async function postTrigger(gateway: Gateway) {
	const { agentId, triggerMessageId } = await openRun(gateway);
	await gateway.rooms.withRoom(gateway.deliveryId, async (room) => {
		const author = room.state().members.find(({ kind }) => kind === "human");
		assert.ok(author);
		await room.append([
			{
				kind: "message.posted",
				message: {
					id: triggerMessageId,
					authorId: author.id,
					body: "Please look",
					mentions: [agentId],
				},
			},
		]);
	});
}

test("a run on the server ends once, and the room says how", async (t) => {
	const { gateway, asked, agents, ...server } = await openAgents(t);
	const { store, deliveryId, queueRun, ending, quiet } = server;
	const { coordinator: sweeper } = await gateway.startAnother();

	async function stop() {
		await store.requestDurableRunCancel((await openRun(gateway)).id, at(0));
	}
	async function endElsewhere() {
		const { id, leaseEpoch } = await openRun(gateway);
		await store.renewDurableRunLease({
			runId: id,
			epoch: leaseEpoch,
			leaseExpiresAt: at(-1),
			updatedAt: at(0),
		});
		await sweeper.reconcileOnce();
	}

	interface Row {
		name: string;
		mention?: Mention;
		work?: AgentRunner;
		hooks?: GateHooks;
		isAsked: boolean;
		// Then the agent gets no workspace, either.
		isTooLate?: boolean;
		story: string[];
	}
	const started = "run.started";
	const manual: Mention = {
		agent: {
			workspace: {
				id: newId.workspace(),
				backing: { kind: "remote-desk" },
				syncMode: "manual",
			},
		},
	};
	const works: Row[] = [
		{ name: "it replies", isAsked: true, story: [started, "succeeded"] },
		{
			name: "it says nothing",
			work: async () => ({ reply: "" }),
			isAsked: true,
			story: [started, "failed: no-reply"],
		},
		{
			name: "it breaks",
			work: breaks,
			isAsked: true,
			story: [started, "failed: agent"],
		},
		{
			name: "it cannot be confined",
			work: async () => {
				throw new RunnerFailedError({
					reason: "sandbox-unavailable",
					detail: "No sandbox.",
				});
			},
			isAsked: true,
			story: [started, "failed: sandbox-unavailable"],
		},
		{
			name: "it shows its steps",
			work: async (_, emit) => {
				steps.forEach(emit);
				return replies();
			},
			isAsked: true,
			story: [started, "step: note", "step: tool", "succeeded"],
		},
		{
			name: "its steps cannot be stored",
			work: async (_, emit) => {
				steps.forEach(emit);
				return replies();
			},
			hooks: { beforeStore: { recordDurableRunSteps: breaks } },
			isAsked: true,
			story: [started, "failed: agent"],
		},
	];
	const cannotStart: Row[] = [
		{
			name: "its trigger is gone",
			mention: { hasTrigger: false },
			isAsked: false,
			story: [started, "failed: agent"],
		},
		{
			name: "its room lags behind",
			mention: { hasTrigger: false },
			hooks: { afterWithRoom: once(() => postTrigger(gateway)) },
			isAsked: true,
			story: [started, "succeeded"],
		},
		{
			name: "its workspace cannot be made",
			hooks: { beforeStore: { insertWorkspace: once(breaks) } },
			isAsked: false,
			story: [started, "failed: agent"],
		},
	];
	const stopped = ["cancelled"];
	const stops: Row[] = [
		{
			name: "stopped before it begins",
			hooks: { afterStore: { claimServerRun: once(stop) } },
			isAsked: false,
			isTooLate: true,
			story: stopped,
		},
		{
			name: "stopped while it gets its files",
			hooks: { beforeStore: { workspace: once(stop) } },
			isAsked: false,
			story: stopped,
		},
		{
			name: "stopped before it starts without files",
			mention: manual,
			hooks: { beforeStore: { workspace: once(stop) } },
			isAsked: false,
			story: stopped,
		},
		{
			name: "stopped while a step is stored",
			work: async (_, emit) => {
				steps.forEach(emit);
				return replies();
			},
			hooks: { beforeStore: { recordDurableRunSteps: once(stop) } },
			isAsked: true,
			story: [started, ...stopped],
		},
		{
			name: "stopped just before its reply is posted",
			hooks: { beforeStore: { settleDurableRun: once(stop) } },
			isAsked: true,
			story: [started, ...stopped],
		},
	];
	const elsewhere = ["failed: server-restarted"];
	const ends: Row[] = [
		{
			name: "ended before it begins",
			hooks: { afterStore: { claimServerRun: once(endElsewhere) } },
			isAsked: false,
			isTooLate: true,
			story: elsewhere,
		},
		{
			name: "ended while it gets its files",
			hooks: { beforeStore: { workspace: once(endElsewhere) } },
			isAsked: false,
			story: elsewhere,
		},
		{
			name: "ended before it starts without files",
			mention: {
				agent: {
					workspace: {
						id: newId.workspace(),
						backing: { kind: "remote-desk" },
						syncMode: "manual",
					},
				},
			},
			hooks: { beforeStore: { workspace: once(endElsewhere) } },
			isAsked: false,
			story: elsewhere,
		},
	];

	for (const row of [...works, ...cannotStart, ...stops, ...ends]) {
		await quiet();
		asked.length = 0;
		agents.work = row.work ?? replies;
		const runId = await gateScope.run(row.hooks ?? {}, () =>
			queueRun("server", row.mention),
		);
		const story = await ending(runId);
		await quiet();
		assert.deepEqual(
			{ name: row.name, isAsked: asked.length === 1, story },
			{ name: row.name, isAsked: row.isAsked, story: row.story },
		);
		assert.deepEqual(await gateway.storyOf(runId), story);
		if (row.isTooLate) {
			const { agentId } = (await store.durableRun(runId)) ?? {};
			assert.ok(agentId);
			const workspace = await store.workspaceByMember(deliveryId, agentId);
			assert.equal(workspace, undefined);
		}
	}
	assert.deepEqual(gateway.errors, []);
});

test("an agent on the server gets and leaves files as its room, its message and its reply ask", async (t) => {
	const { gateway, agents, ...server } = await openAgents(t);
	const { store, objectStore, rooms, deliveryId, queueRun, ending, quiet } =
		server;
	const remote = new TextEncoder().encode("From the room");
	const sha256 = sha256OfBytes(remote);

	interface Asks {
		syncMode: SyncMode;
		message?: MessageSyncOverride;
		reply?: WorkspaceSyncDirective;
		isRoomLate?: boolean;
		isFileLost?: boolean;
		isIdle?: boolean;
	}
	async function run(asks: Asks) {
		const [agentId, workspaceId] = [newId.member(), newId.workspace()];
		const report = `report-${agentId}.md`;
		const workspace = await store.insertWorkspace({
			id: workspaceId,
			deliveryId,
			memberId: agentId,
			hostKind: "server",
			machineId: null,
			backing: { kind: "remote-desk" },
			syncMode: asks.syncMode,
			createdAt: at(-60),
			updatedAt: at(-60),
		});
		await store.commitWorkspaceManifest({
			id: workspaceId,
			expectedRevision: workspace.remoteRevision,
			files: [
				{
					path: "remote.txt",
					bytes: remote.byteLength,
					sha256,
					mediaType: "text/plain",
				},
			],
			syncedAt: at(-50),
		});
		if (!asks.isFileLost) {
			const key = objectStore.workspaceBlobKey(workspaceId, sha256);
			await objectStore.putObject(key, remote, "text/plain");
		}
		await rooms.withRoom(deliveryId, (room) =>
			room.append([
				workspaceUpdatedEvent(workspace, { lastSyncError: "An old error" }),
			]),
		);

		const did: string[] = [];
		const root = serverWorkspaceRoot(gateway.dataDir, workspaceId);
		agents.work = async ({ workspace: { rootPath } }) => {
			assert.equal(rootPath, root);
			if (existsSync(join(root, "remote.txt"))) did.push("sees the desk");
			if (!asks.isIdle) {
				writeFileSync(join(root, "notes.txt"), "Mine");
				writeFileSync(join(root, "outbox", report), "Ready");
			}
			const directive = `\n\n\`\`\`pupa-sync\n${JSON.stringify(asks.reply)}\n\`\`\``;
			return { reply: `Done.${asks.reply ? directive : ""}` };
		};
		// The server looks for more work after a run, and must not take this one
		// before the hooks apply.
		await quiet();
		const runId = await gateScope.run(
			asks.isRoomLate
				? { afterWithRoom: once(() => postTrigger(gateway)) }
				: {},
			() =>
				queueRun("server", {
					agentId,
					run: { sync: asks.message },
					hasTrigger: !asks.isRoomLate,
				}),
		);
		const story = await ending(runId);

		const published = await store.latestRoomArtifacts(deliveryId);
		if (published.some(({ name }) => name === report)) did.push("publishes");
		const after = await store.workspace(workspaceId);
		if (after?.manifest.some(({ path }) => path === "notes.txt")) {
			did.push("pushes");
		}
		if (
			!did.includes("sees the desk") &&
			existsSync(join(root, "remote.txt"))
		) {
			did.push("pulls the desk later");
		}
		if (readdirSync(join(root, "inbox"), { recursive: true }).length > 0) {
			did.push("has the room's files");
		}
		const error = await rooms.withRoom(
			deliveryId,
			async (room) => workspaceOfMember(room.state(), agentId)?.lastSyncError,
		);
		const said = { "An old error": "keeps the error" }[error ?? ""];
		did.push(said ?? (error === null ? "clears the error" : "has a new error"));
		return [...did, story.at(-1)].join(", ");
	}

	// Now the room has a file of its own.
	await run({ syncMode: "auto" });
	const late = { isRoomLate: true };
	const both = { pull: true, push: true };
	const neither = { pull: false, push: false };
	const rows: Array<[Asks, string]> = [
		[
			{ syncMode: "auto" },
			"sees the desk, publishes, pushes, has the room's files, clears the error, succeeded",
		],
		[{ syncMode: "manual" }, "keeps the error, succeeded"],
		[{ syncMode: "auto", message: neither }, "keeps the error, succeeded"],
		[
			{ syncMode: "manual", message: { pull: true } },
			"sees the desk, has the room's files, keeps the error, succeeded",
		],
		[
			{ syncMode: "manual", message: both },
			"sees the desk, publishes, pushes, has the room's files, clears the error, succeeded",
		],
		// Without a pull it does not know what it would overwrite.
		[
			{ syncMode: "manual", message: { push: true } },
			"has a new error, failed: agent",
		],
		[
			{ syncMode: "auto", reply: { pushDesk: false } },
			"sees the desk, publishes, has the room's files, keeps the error, succeeded",
		],
		[
			{ syncMode: "auto", reply: { publishOutbox: false } },
			"sees the desk, pushes, has the room's files, clears the error, succeeded",
		],
		[
			{ syncMode: "manual", reply: { publishOutbox: true } },
			"publishes, keeps the error, succeeded",
		],
		[
			{ syncMode: "manual", reply: { pullDesk: true } },
			"pulls the desk later, keeps the error, succeeded",
		],
		[
			{ syncMode: "manual", reply: { pullArtifacts: "latest" } },
			"has the room's files, keeps the error, succeeded",
		],
		[{ syncMode: "auto", isFileLost: true }, "has a new error, failed: agent"],
		[
			{ syncMode: "auto", isIdle: true },
			"sees the desk, has the room's files, clears the error, succeeded",
		],
		[
			{ syncMode: "manual", message: { pull: true }, isIdle: true },
			"sees the desk, has the room's files, keeps the error, succeeded",
		],
		[
			{ syncMode: "auto", reply: { publishOutbox: false }, isIdle: true },
			"sees the desk, has the room's files, keeps the error, succeeded",
		],
		[
			{ syncMode: "auto", ...late },
			"sees the desk, publishes, pushes, has the room's files, clears the error, succeeded",
		],
		[{ syncMode: "manual", ...late }, "keeps the error, succeeded"],
		[
			{ syncMode: "manual", message: both, ...late },
			"sees the desk, publishes, pushes, has the room's files, clears the error, succeeded",
		],
		[
			{ syncMode: "auto", message: neither, ...late },
			"keeps the error, succeeded",
		],
	];
	for (const [asks, outcome] of rows) {
		assert.deepEqual([asks, await run(asks)], [asks, outcome]);
	}
});

test("an agent on the server is asked with its own settings and the files of its message", async (t) => {
	const { asked, agents, ...server } = await openAgents(t);
	const { objectStore, deliveryId, queueRun, ending } = server;
	const chart: MessageImage = {
		id: newId.image(),
		name: "chart.png",
		mediaType: "image/png",
		bytes: 5,
	};
	const bytes = new TextEncoder().encode("chart");
	await objectStore.putObject(
		objectStore.committedKey(deliveryId, chart.id),
		bytes,
		chart.mediaType,
	);
	const thinking: Thinking = {
		runner: "claude-code",
		effort: "high",
		ultracode: false,
	};
	const permissions = {
		...defaultClaudePermissions,
		allowDomains: ["example.com"],
	};
	const seen: string[] = [];
	agents.work = async ({ images = [] }) => {
		seen.push(...images.map(({ path }) => readFileSync(path, "utf8")));
		return replies();
	};
	const runId = await queueRun("server", {
		agent: { model: "claude-opus-5-5", permissions },
		run: { thinking },
		message: { images: [chart] },
	});
	assert.deepEqual(await ending(runId), ["run.started", "succeeded"]);
	const [request] = asked;
	assert.ok(request);
	assert.equal(request.model, "claude-opus-5-5");
	assert.deepEqual(request.thinking, thinking);
	assert.deepEqual(request.permissions, {
		runner: "claude-code",
		...permissions,
	});
	assert.deepEqual(
		request.images?.map(({ name, mediaType }) => ({ name, mediaType })),
		[{ name: chart.name, mediaType: chart.mediaType }],
	);
	assert.deepEqual(seen, ["chart"]);
	await server.quiet();
	assert.deepEqual(
		request.images?.filter(({ path }) => existsSync(path)),
		[],
	);

	// The settings are for the program that the agent used back then.
	const changed = await queueRun("server", {
		run: {
			thinking: {
				runner: "codex",
				modelReasoningEffort: "high",
				serviceTier: null,
			},
		},
	});
	assert.deepEqual(await ending(changed), ["run.started", "succeeded"]);
	assert.equal(asked[1]?.thinking, undefined);
	assert.equal(asked[1]?.images, undefined);

	const unreadable = await queueRun("server", {
		message: { images: [{ ...chart, id: newId.image() }] },
	});
	assert.deepEqual(await ending(unreadable), ["run.started", "failed: agent"]);
	assert.equal(asked.length, 2);
});

test("an agent on the server keeps its lease, and hears a stop that reached only the database", async (t) => {
	const { gateway, asked, agents, ...server } = await openAgents(t);
	const { store, queueRun, ending, quiet, pass } = server;
	const { coordinator: other } = await gateway.startAnother();
	agents.work = untilStopped;

	const runId = await queueRun("server");
	await quiet();
	for (let seconds = 0; seconds < 3; seconds += 0.5) {
		await pass(0.5);
		await other.reconcileOnce();
	}
	assert.equal((await store.durableRun(runId))?.status, "leased");
	assert.equal(asked[0]?.signal.aborted, false);
	await store.requestDurableRunCancel(runId, at(3));
	await pass(0.5);
	assert.equal(asked[0]?.signal.aborted, true);
	assert.deepEqual(await ending(runId), ["run.started", "cancelled"]);

	const ended = await queueRun("server");
	await quiet();
	await store.settleDurableRun({ runId: ended, updatedAt: at(4) });
	await pass(0.5);
	assert.equal(asked[1]?.signal.aborted, true);
	assert.deepEqual(await gateway.storyOf(ended), ["run.started"]);
});

test("a run whose agent is lost ends at a later sweep, and the agent's next run begins", async (t) => {
	const { gateway, ...server } = await openAgents(t);
	const { store, queueRun, ending, quiet, pass, errors } = server;
	const agentId = newId.member();
	const lost = await gateScope.run(
		{ beforeStore: { settleDurableRun: breaks } },
		() => queueRun("server", { agentId }),
	);
	await quiet();
	assert.deepEqual(errors, ["run.lifecycle_failed"]);
	const next = await queueRun("server", { agentId });
	await quiet();
	assert.equal((await store.durableRun(next))?.status, "queued");
	await pass(2);
	assert.deepEqual(await ending(lost), [
		"run.started",
		"failed: server-restarted",
	]);
	assert.deepEqual(await ending(next), ["run.started", "succeeded"]);
});

test("a server runs as many agents as it may, and starts the next at once", async (t) => {
	const { asked, agents, ...server } = await openAgents(t, {
		maxServerConcurrency: 2,
	});
	const { store, queueRun, quiet } = server;
	const finish: Array<() => void> = [];
	agents.work = (request) => {
		const { promise, resolve } = Promise.withResolvers<{ reply: string }>();
		finish.push(() => resolve({ reply: "Done." }));
		return Promise.race([promise, untilStopped(request)]);
	};
	async function standing() {
		await quiet();
		const runs = await store.unfinishedDurableRuns();
		return { asked: asked.length, runs: runs.map(({ status }) => status) };
	}

	// It is looking for more work while the second run arrives.
	let searches = 0;
	await gateScope.run(
		{
			afterStore: {
				claimServerRun: async () => {
					searches += 1;
					if (searches === 2) await queueRun("server");
				},
			},
		},
		() => queueRun("server"),
	);
	assert.deepEqual(await standing(), { asked: 2, runs: ["leased", "leased"] });

	await queueRun("server");
	assert.deepEqual(await standing(), {
		asked: 2,
		runs: ["leased", "leased", "queued"],
	});
	finish[0]?.();
	assert.deepEqual(await standing(), { asked: 3, runs: ["leased", "leased"] });
});

test("a server that stops ends the runs of its agents and leaves the others to the next one", async (t) => {
	const { gateway, asked, agents, ...server } = await openAgents(t, {
		maxServerConcurrency: 1,
	});
	const { store, coordinator, queueRun, ending, quiet } = server;
	agents.work = untilStopped;
	const working = await queueRun("server");
	await quiet();
	const waits = await queueRun("server");
	await coordinator.shutdown();
	assert.equal(asked[0]?.signal.aborted, true);
	assert.deepEqual(await ending(working), ["run.started", "cancelled"]);
	assert.equal((await store.durableRun(waits))?.status, "queued");

	await gateway.startAnother({ serverRunner: replies });
	assert.deepEqual(await ending(waits), ["run.started", "succeeded"]);
});

test("the checks a room agreed to run where the agent left its files, and a red one asks it once more", async (t) => {
	const { asked, agents, ...server } = await openAgents(t);
	const { store, rooms, deliveryId, queueRun, ending } = server;
	const checks = {
		green: { id: newId.check(), command: "test -f report.txt" },
		red: { id: newId.check(), command: "test -f sources.txt" },
		shown: { id: newId.check(), command: "touch shown.txt" },
		droppedLate: { id: newId.check(), command: "touch dropped.txt" },
	};
	async function decide(ids: CheckId[], isAgreed: boolean, runs: boolean) {
		await rooms.withRoom(deliveryId, async (room) => {
			const by = room.state().members.find(({ kind }) => kind === "human")?.id;
			assert.ok(by);
			const decision = { by, agreed: isAgreed, authorizesRun: runs };
			await room.append(
				ids.map((checkId) => ({
					kind: "check.decided" as const,
					checkId,
					...decision,
				})),
			);
		});
	}
	await rooms.withRoom(deliveryId, async (room) => {
		const [author] = room.state().members;
		assert.ok(author);
		await room.append([
			{
				kind: "check.proposed",
				proposedBy: author.id,
				checks: Object.entries(checks).map(([title, check]) => ({
					title,
					...check,
				})),
			},
		]);
	});
	const { green, red, shown, droppedLate } = checks;
	await decide([green.id, red.id, droppedLate.id], true, true);
	await decide([shown.id], true, false);

	agents.work = async ({ workspace }) => {
		const isRepair = asked.length > 1;
		const name = isRepair ? "sources.txt" : "report.txt";
		writeFileSync(join(workspace.rootPath, name), "24 rows");
		if (!isRepair) await decide([droppedLate.id], false, false);
		return { reply: "Done." };
	};
	const runId = await queueRun("server");
	await ending(runId);
	await server.coordinator.drainOutboxOnce();
	const repair = await openRun(server.gateway);
	await ending(repair.id);
	assert.deepEqual(await store.unfinishedDurableRuns(), []);
	const events = await store.eventsAfter(deliveryId, 0);
	const outcomes = events.flatMap((event) =>
		event.kind === "check.ran"
			? [[event.runId, event.checkId, event.outcome.status]]
			: [],
	);
	assert.deepEqual(outcomes, [
		[runId, green.id, "passed"],
		[runId, red.id, "failed"],
		[repair.id, green.id, "passed"],
		[repair.id, red.id, "passed"],
	]);
	assert.equal(asked.length, 2);
	const root = asked[0]?.workspace.rootPath;
	assert.ok(root);
	assert.deepEqual(
		readdirSync(root)
			.filter((name) => name.endsWith(".txt"))
			.sort(),
		["report.txt", "sources.txt"],
	);
});

test("a person can speak in a room while an agent reports very many steps", async (t) => {
	const { gateway, agents, ...server } = await openAgents(t);
	const { store, rooms, deliveryId, queueRun, ending } = server;
	const many = 400;
	agents.work = async (_request, emit) => {
		for (let count = 0; count < many; count += 1) {
			emit({ kind: "note", text: "Reading" });
		}
		return replies();
	};
	// Bound here, because the hook runs inside a turn of the room.
	const speak = AsyncResource.bind(() =>
		rooms.withRoom(deliveryId, async (room) => {
			const author = room.state().members.find(({ kind }) => kind === "human");
			assert.ok(author);
			const message = { id: newId.message(), authorId: author.id };
			const said = { ...message, body: "Wait", mentions: [] };
			await room.append([{ kind: "message.posted", message: said }]);
		}),
	);
	const spoken: Array<Promise<unknown>> = [];
	const runId = await gateScope.run(
		{
			beforeStore: {
				recordDurableRunSteps: async () => {
					spoken.push(speak());
				},
			},
		},
		() => queueRun("server"),
	);
	await ending(runId);
	await Promise.all(spoken);

	const events = await store.eventsAfter(deliveryId, 0);
	const order = events.map(({ kind }) => (kind === "run.progress" ? "." : " "));
	const waits = order
		.join("")
		.split(" ")
		.map((between) => between.length);
	assert.equal(order.filter((sign) => sign === ".").length, many);
	assert.ok(Math.max(...waits) < many / 2, String(waits));
});
