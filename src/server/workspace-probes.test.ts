import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { newId } from "../../packages/contract/src/ids.ts";
import {
	machinePaths,
	WorkspaceProbeWaitReply,
} from "../../packages/contract/src/machine-api.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import {
	contractHeader,
	contractVersion,
} from "../../packages/contract/src/version.ts";
import {
	Delivery,
	MachineList,
	paths,
} from "../../packages/contract/src/web-api.ts";
import { runMachine } from "../machine/run-machine.ts";
import type { AgentRunner } from "../runtime/runner.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import {
	addAgent,
	createDelivery,
	createMachine,
	eventually,
	expectError,
	finishedRuns,
	json,
	listen,
	quietLog,
	readEvents,
	setUpAdmin,
	startPupa,
	tempDir,
} from "./testing.ts";

const macPath = "/Users/carota/Documents/GitHub/pupa";
const kept: string[] = [];
after(() => {
	for (const dir of kept) rmSync(dir, { recursive: true, force: true });
});

const machineHeaders = (token: string) => ({
	[contractHeader]: String(contractVersion.machine),
	authorization: `Bearer ${token}`,
	"content-type": "application/json",
});

const heartbeat = async (
	app: Awaited<ReturnType<typeof startPupa>>["app"],
	token: string,
	contract = String(contractVersion.machine),
) => {
	const response = await app.request(machinePaths.heartbeat, {
		method: "POST",
		headers: {
			...machineHeaders(token),
			[contractHeader]: contract,
		},
		body: JSON.stringify({
			connectionId: newId.machineConnection(),
			register: true,
			contractVersion: contract,
			programs: readyReport(),
			runs: [],
		}),
	});
	assert.equal(response.status, 200);
	await response.body?.cancel();
};

const poll = async (
	app: Awaited<ReturnType<typeof startPupa>>["app"],
	token: string,
	signal: AbortSignal,
	answer: (
		path: string,
	) => { found: true; path: string } | { found: false; path: null },
	asked: string[],
) => {
	const headers = machineHeaders(token);
	while (!signal.aborted) {
		const response = await app.request(machinePaths.workspaceProbes, {
			method: "POST",
			headers,
			body: JSON.stringify({ waitMs: 1_000 }),
			signal,
		});
		if (signal.aborted || response.status !== 200) {
			await response.body?.cancel();
			return;
		}
		const body = WorkspaceProbeWaitReply.parse(await json(response));
		if (body.probe === null) continue;
		asked.push(body.probe.path);
		const posted = await app.request(
			machinePaths.workspaceProbeReport(body.probe.id),
			{
				method: "POST",
				headers,
				body: JSON.stringify(answer(body.probe.path)),
			},
		);
		assert.equal(posted.status, 204);
		await posted.body?.cancel();
	}
};

test("a directory on a connected computer is accepted when this process cannot see it", async () => {
	const pupa = await startPupa();
	const { client } = await setUpAdmin(pupa.app);
	const machine = await createMachine(client, "这台电脑");
	await heartbeat(pupa.app, machine.token);
	const asked: string[] = [];
	const stop = new AbortController();
	const polling = poll(
		pupa.app,
		machine.token,
		stop.signal,
		(path) =>
			path === macPath
				? { found: true, path: macPath }
				: { found: false, path: null },
		asked,
	);
	try {
		const delivery = await createDelivery(client, {
			title: "本地仓库",
			workspaceDir: macPath,
		});
		assert.equal(delivery.workspaceDir, macPath);
		assert.deepEqual(asked, [macPath]);

		const root = tempDir();
		const here = realpathSync(root);
		const local = await createDelivery(client, {
			title: "服务器上看得到",
			workspaceDir: root,
		});
		assert.equal(local.workspaceDir, here);
		assert.deepEqual(asked, [macPath]);
	} finally {
		stop.abort();
		await polling.catch(() => {});
		await pupa.close();
	}
});

test("a connected computer that cannot see the path still refuses it", async (t) => {
	const pupa = await startPupa();
	const server = await listen(pupa.app);
	t.after(() => {
		server.close();
	});
	const { client } = await setUpAdmin(pupa.app);
	const machine = await createMachine(client, "这台电脑");
	const stopping = new AbortController();
	const running = runMachine({
		serverUrl: server.url,
		token: machine.token,
		workspaceDir: tempDir(),
		runners: { "claude-code": createScriptedRunner() },
		log: quietLog,
		signal: stopping.signal,
		retryDelaysMs: [5],
		probe: async () => readyReport(),
		childrenDir: tempDir(),
	});
	running.catch(() => {});
	t.after(async () => {
		stopping.abort();
		await running.catch(() => {});
		await pupa.close();
	});
	await eventually(async () => {
		const list = MachineList.parse(
			await json(await client.get(paths.machines)),
		);
		return list.machines.some(
			(item) => item.id === machine.machine.id && item.online,
		);
	}, "the computer is connected");

	await expectError(
		await client.post(paths.deliveries, {
			title: "没有这个目录",
			workspaceDir: macPath,
		}),
		400,
		"workspace_not_a_directory",
	);
});

test("an old machine, a relative path, and a file are refused without using another computer", async () => {
	const pupa = await startPupa();
	const { client } = await setUpAdmin(pupa.app);
	const machine = await createMachine(client, "旧机器");
	await heartbeat(pupa.app, machine.token, "1.10.0");
	const asked: string[] = [];
	const stop = new AbortController();
	const polling = poll(
		pupa.app,
		machine.token,
		stop.signal,
		() => ({ found: true, path: macPath }),
		asked,
	);
	const root = mkdtempSync(join(tmpdir(), "pupa-workspace-file-"));
	kept.push(root);
	const file = join(root, "notes.txt");
	writeFileSync(file, "x");
	try {
		for (const workspaceDir of ["relative/dir", file, macPath]) {
			await expectError(
				await client.post(paths.deliveries, { title: "不行", workspaceDir }),
				400,
				"workspace_not_a_directory",
			);
		}
		assert.deepEqual(asked, []);
		const empty = await createDelivery(client, {
			title: "留空",
			workspaceDir: null,
		});
		assert.equal(typeof empty.workspaceDir, "string");
	} finally {
		stop.abort();
		await polling.catch(() => {});
		await pupa.close();
	}
});

test("an agent on that computer is started in the directory the computer resolved", async (t) => {
	const pupa = await startPupa();
	const server = await listen(pupa.app);
	t.after(() => server.close());
	const { client } = await setUpAdmin(pupa.app);
	const machine = await createMachine(client, "这台电脑");
	await heartbeat(pupa.app, machine.token);
	const stopPoll = new AbortController();
	const polling = poll(
		pupa.app,
		machine.token,
		stopPoll.signal,
		() => ({ found: true, path: macPath }),
		[],
	);
	const delivery = await createDelivery(client, {
		title: "在这台电脑上",
		workspaceDir: macPath,
	});
	assert.equal(delivery.workspaceDir, macPath);
	stopPoll.abort();
	await polling.catch(() => {});

	const worker = await createMachine(client, "跑 Agent 的电脑");
	let seen = "";
	const runner: AgentRunner = async (request) => {
		seen = request.workspaceDir;
		return { reply: "目录可以用。" };
	};
	const stopping = new AbortController();
	const running = runMachine({
		serverUrl: server.url,
		token: worker.token,
		workspaceDir: tempDir(),
		runners: { "claude-code": runner },
		log: quietLog,
		signal: stopping.signal,
		retryDelaysMs: [5],
		probe: async () => readyReport(),
		childrenDir: tempDir(),
	});
	running.catch(() => {});
	t.after(async () => {
		stopping.abort();
		await running.catch(() => {});
		await pupa.close();
	});
	await eventually(async () => {
		const list = MachineList.parse(
			await json(await client.get(paths.machines)),
		);
		const current = list.machines.find((item) => item.id === worker.machine.id);
		return (
			current?.online === true &&
			current.programs["claude-code"].state === "ready"
		);
	}, "the computer can run an agent");
	await addAgent(client, delivery.id, "claude", {
		kind: "machine",
		machineId: worker.machine.id,
		acceptsRoomCommands: true,
	});
	await client.post(paths.messages(delivery.id), {
		body: "@claude 看一下工作目录",
	});
	const events = await readEvents(client, delivery.id, finishedRuns(1));
	assert.equal(seen, macPath);
	assert.equal(
		events.some(
			(event) =>
				event.kind === "message.posted" &&
				event.message.body === "目录可以用。",
		),
		true,
	);
	assert.equal(Delivery.parse(delivery).workspaceDir, macPath);
});
