import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { HttpBindings } from "@hono/node-server";
import type { DeliveryId } from "../../packages/contract/src/ids.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import { MachineList, paths } from "../../packages/contract/src/web-api.ts";
import { runMachine } from "../machine/run-machine.ts";
import type { AgentRunner } from "../runtime/runner.ts";
import { startFakeS3Server } from "./test-s3.ts";
import {
	addAgent,
	createDelivery,
	createMachine,
	eventually,
	json,
	listen,
	quietLog,
	say,
	setUpAdmin,
	startPupa,
	tempDir,
} from "./testing.ts";

const fileCount = 40;

async function roomOf(
	pupa: Awaited<ReturnType<typeof startPupa>>,
	deliveryId: DeliveryId,
) {
	const state = await pupa.rooms.withRoom(deliveryId, async (open) =>
		open.state(),
	);
	assert.ok(state);
	const [workspace] = state.workspaces.values();
	assert.ok(workspace);
	return { state, workspace };
}

const writeProject: AgentRunner = async ({ workspace }) => {
	mkdirSync(join(workspace.rootPath, "src"), { recursive: true });
	for (let index = 0; index < fileCount; index += 1) {
		writeFileSync(
			join(workspace.rootPath, "src", `file-${index}.txt`),
			`contents of file ${index}`,
		);
	}
	return { reply: "The project is written." };
};

// A server with S3 storage, a machine connected to it over a real socket, and
// one agent on that machine. link.cuts decides which blob uploads lose their
// connection.
async function connectMachine(t: TestContext, runner: AgentRunner) {
	const s3 = await startFakeS3Server();
	t.after(() => s3.close());
	const pupa = await startPupa({
		s3: {
			endpoint: s3.endpoint,
			bucket: s3.bucket,
			region: s3.region,
			accessKeyId: s3.accessKeyId,
			secretAccessKey: s3.secretAccessKey,
		},
	});
	t.after(() => pupa.close());
	const link = {
		uploadsStarted: 0,
		sent: [] as string[],
		cuts: (_uploadsStarted: number): boolean => false,
	};
	const http = await listen(pupa.app, (request, env) => {
		const step = /\/blobs\/([0-9a-f]{64})\/(uploads|complete)$/.exec(
			new URL(request.url).pathname,
		);
		if (step?.[2] === "complete") link.sent.push(step[1] ?? "");
		if (step?.[2] !== "uploads") return undefined;
		link.uploadsStarted += 1;
		if (!link.cuts(link.uploadsStarted)) return undefined;
		(env as HttpBindings).incoming.socket.destroy();
		return new Response(null, { status: 503 });
	});
	t.after(() => http.close());

	const ana = await setUpAdmin(pupa.app);
	const delivery = await createDelivery(ana.client);
	const { machine, token } = await createMachine(ana.client);
	const stopping = new AbortController();
	const running = runMachine({
		serverUrl: http.url,
		token,
		workspacesRoot: tempDir(),
		childrenDir: tempDir(),
		retryDelaysMs: [5, 5, 5, 5],
		probe: async () => readyReport(),
		log: quietLog,
		signal: stopping.signal,
		runners: { "claude-code": runner },
	});
	t.after(async () => {
		stopping.abort();
		await running.catch(() => {});
	});
	await eventually(async () => {
		const { machines } = MachineList.parse(
			await json(await ana.client.get(paths.machines)),
		);
		return machines[0]?.programs["claude-code"].state === "ready";
	}, "the machine is ready");
	await addAgent(ana.client, delivery.id, "worker", {
		kind: "machine",
		machineId: machine.id,
		acceptsRoomCommands: true,
	});

	return {
		client: ana.client,
		deliveryId: delivery.id,
		link,
		room: () => roomOf(pupa, delivery.id),
	};
}

async function finishedRun(room: () => ReturnType<typeof roomOf>) {
	await eventually(async () => {
		const [run] = (await room()).state.runs.values();
		return run?.status.kind === "finished";
	}, "the run finishes");
	const { state, workspace } = await room();
	const [run] = state.runs.values();
	assert.ok(run?.status.kind === "finished");
	const replies = state.items.flatMap((item) =>
		item.kind === "message" && item.message.authorId === run.agentId
			? [item.message.body]
			: [],
	);
	return { outcome: run.status.outcome, replies, workspace };
}

async function nextRun(
	client: Awaited<ReturnType<typeof connectMachine>>["client"],
	deliveryId: DeliveryId,
	room: () => ReturnType<typeof roomOf>,
	count: number,
) {
	await say(client, deliveryId, "@worker go on");
	await eventually(async () => {
		const runs = [...(await room()).state.runs.values()];
		return (
			runs.length === count &&
			runs.every(({ status }) => status.kind === "finished")
		);
	}, `run ${count} finishes`);
	return (await room()).workspace;
}

async function push(
	client: Awaited<ReturnType<typeof connectMachine>>["client"],
	deliveryId: DeliveryId,
	workspaceId: Parameters<typeof paths.syncWorkspace>[1],
) {
	const response = await client.post(
		paths.syncWorkspace(deliveryId, workspaceId),
		{ direction: "push" },
	);
	assert.equal(response.status, 202);
}

test("a first push finishes over a connection that keeps dropping, and sends no file twice", async (t) => {
	const { client, deliveryId, link, room } = await connectMachine(
		t,
		writeProject,
	);
	// One upload in five loses its connection: more drops than one push may
	// retry, but never two in a row.
	link.cuts = (uploadsStarted) => uploadsStarted % 5 === 0;

	await say(client, deliveryId, "@worker write the project");
	const { outcome, replies, workspace } = await finishedRun(room);

	assert.equal(outcome.kind, "succeeded");
	assert.deepEqual(replies, ["The project is written."]);
	assert.equal(workspace.remoteRevision, 1);
	assert.equal(workspace.lastSyncError, null);
	assert.equal(link.sent.length, fileCount);
	assert.equal(new Set(link.sent).size, fileCount);
});

test("a run keeps its reply when its files cannot be pushed, and a later push sends only what is missing", async (t) => {
	const { client, deliveryId, link, room } = await connectMachine(
		t,
		writeProject,
	);
	link.cuts = () => link.sent.length >= 10;

	await say(client, deliveryId, "@worker write the project");
	const failed = await finishedRun(room);

	assert.equal(failed.outcome.kind, "succeeded");
	assert.deepEqual(failed.replies, ["The project is written."]);
	assert.equal(failed.workspace.remoteRevision, 0);
	assert.match(failed.workspace.lastSyncError ?? "", /^工作区同步失败：./);
	assert.equal(link.sent.length, 10);

	link.cuts = (uploadsStarted) => uploadsStarted % 5 === 0;
	await push(client, deliveryId, failed.workspace.id);
	await eventually(
		async () => (await room()).workspace.remoteRevision === 1,
		"the push commits",
	);

	assert.equal((await room()).workspace.lastSyncError, null);
	assert.equal(link.sent.length, fileCount);
	assert.equal(new Set(link.sent).size, fileCount);
});

test("the next run keeps the files a push left behind and brings them to the server", async (t) => {
	const seen: string[] = [];
	const drafts = ["first", "second", undefined];
	const { client, deliveryId, link, room } = await connectMachine(
		t,
		async ({ workspace }) => {
			const notes = join(workspace.rootPath, "notes.md");
			const draft = drafts.shift();
			if (draft === undefined) {
				seen.push(readFileSync(notes, "utf8"));
			} else {
				writeFileSync(notes, draft);
			}
			return { reply: "Done." };
		},
	);
	function afterRun(count: number) {
		return nextRun(client, deliveryId, room, count);
	}

	assert.equal((await afterRun(1)).remoteRevision, 1);
	link.cuts = () => true;
	const cut = await afterRun(2);
	assert.equal(cut.remoteRevision, 1);
	assert.notEqual(cut.lastSyncError, null);

	link.cuts = () => false;
	const caughtUp = await afterRun(3);
	assert.deepEqual(seen, ["second"]);
	assert.equal(caughtUp.remoteRevision, 2);
	assert.equal(caughtUp.lastSyncError, null);
});

test("a server agent's run keeps its reply and its files when they cannot be pushed", async (t) => {
	const seen: string[] = [];
	const drafts = ["first", "second", undefined];
	const pupa = await startPupa({
		runner: async ({ workspace }) => {
			const notes = join(workspace.rootPath, "notes.md");
			// Longer than a workspace path may be, so the push refuses it.
			const unfit = join(workspace.rootPath, `${"n".repeat(200)}.txt`);
			const draft = drafts.shift();
			if (draft === undefined) {
				seen.push(readFileSync(notes, "utf8"));
				rmSync(unfit);
				return { reply: "Done." };
			}
			writeFileSync(notes, draft);
			if (draft === "second") writeFileSync(unfit, "x");
			return { reply: "Done." };
		},
	});
	t.after(() => pupa.close());
	const ana = await setUpAdmin(pupa.app);
	const { id } = await createDelivery(ana.client);
	await addAgent(ana.client, id, "worker");
	function room() {
		return roomOf(pupa, id);
	}
	function afterRun(count: number) {
		return nextRun(ana.client, id, room, count);
	}

	assert.equal((await afterRun(1)).remoteRevision, 1);
	const refused = await afterRun(2);
	assert.equal(refused.remoteRevision, 1);
	assert.match(refused.lastSyncError ?? "", /^工作区同步失败：./);
	const { runs, items } = (await room()).state;
	for (const { status } of runs.values()) {
		assert.ok(status.kind === "finished");
		assert.equal(status.outcome.kind, "succeeded");
	}
	assert.equal(items.filter(({ kind }) => kind === "message").length, 4);

	const caughtUp = await afterRun(3);
	assert.deepEqual(seen, ["second"]);
	assert.equal(caughtUp.remoteRevision, 2);
	assert.equal(caughtUp.lastSyncError, null);
});
