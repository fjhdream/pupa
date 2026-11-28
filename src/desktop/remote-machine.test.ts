import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readyReport } from "../../packages/contract/src/programs.ts";
import { MachineList, paths } from "../../packages/contract/src/web-api.ts";
import {
	MachineReplacedError,
	MachineTokenRejectedError,
	runMachine,
} from "../machine/run-machine.ts";
import { createLogger } from "../runtime/log.ts";
import { createScriptedRunner } from "../runtime/runners/scripted.ts";
import {
	eventually,
	json,
	listen,
	setUpAdmin,
	startPupa,
	tempDir,
} from "../server/testing.ts";
import { connectRemoteMachine } from "./remote-machine.ts";

test("after sign-in this computer connects with a machine token while DATABASE_URL is unset", async (t) => {
	const previous = process.env.DATABASE_URL;
	delete process.env.DATABASE_URL;
	t.after(() => {
		if (previous === undefined) delete process.env.DATABASE_URL;
		else process.env.DATABASE_URL = previous;
	});
	assert.equal(process.env.DATABASE_URL, undefined);

	const pupa = await startPupa({
		runner: async () => {
			throw new Error("This agent must not run on the server.");
		},
	});
	const server = await listen(pupa.app);
	const ana = await setUpAdmin(pupa.app);
	const bindingDir = tempDir();
	const workspaceDir = tempDir();
	const lines: string[] = [];
	const log = createLogger((line) => {
		lines.push(line);
	});
	t.after(async () => {
		server.close();
		await pupa.close();
	});

	const connect: Parameters<typeof connectRemoteMachine>[0]["connect"] = async (
		link,
	) => {
		try {
			await runMachine({
				...link,
				runners: { "claude-code": createScriptedRunner() },
				probe: async () => readyReport(),
				retryDelaysMs: [5, 5],
			});
			return "stopped";
		} catch (error) {
			if (error instanceof MachineTokenRejectedError) return "token-rejected";
			if (error instanceof MachineReplacedError) return "replaced";
			throw error;
		}
	};

	const stopping = new AbortController();
	const done = connectRemoteMachine({
		serverUrl: server.url,
		cookie: ana.client.cookie ?? "",
		machineName: "Desk",
		workspaceDir,
		bindingDir,
		log,
		signal: stopping.signal,
		connect,
	});
	t.after(() => stopping.abort());

	const machines = async () =>
		MachineList.parse(await json(await ana.client.get(paths.machines)))
			.machines;

	await eventually(async () => {
		const list = await machines();
		return (
			list.length === 1 && list[0]?.online === true && list[0].name === "Desk"
		);
	}, "the desktop machine is online");

	const [fileName] = readdirSync(bindingDir);
	assert.ok(fileName !== undefined);
	const file = join(bindingDir, fileName);
	assert.equal(statSync(file).mode & 0o777, 0o600);
	const stored = JSON.parse(readFileSync(file, "utf8")) as { token: string };
	assert.match(stored.token, /^pmt_/);
	assert.equal(
		lines.some((line) => line.includes(stored.token)),
		false,
	);
	assert.equal(process.env.DATABASE_URL, undefined);

	stopping.abort();
	await done;

	const again = new AbortController();
	const second = connectRemoteMachine({
		serverUrl: server.url,
		cookie: ana.client.cookie ?? "",
		machineName: "Desk",
		workspaceDir,
		bindingDir,
		log,
		signal: again.signal,
		connect,
	});
	await eventually(async () => {
		const list = await machines();
		return list.length === 1 && list[0]?.online === true;
	}, "the same machine connects again");
	again.abort();
	await second;

	const signedOut = await connectRemoteMachine({
		serverUrl: server.url,
		cookie: "",
		machineName: "Desk",
		workspaceDir,
		bindingDir,
		log,
		signal: AbortSignal.timeout(1000),
		connect: async () => {
			throw new Error("a signed-out desktop must not connect");
		},
	});
	assert.equal(signedOut, "signed-out");
	assert.equal((await machines()).length, 1);
});
