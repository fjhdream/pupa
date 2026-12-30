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
import { followRemoteSignIn } from "./follow-sign-in.ts";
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
	const workspacesRoot = tempDir();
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
				childrenDir: workspacesRoot,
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
		workspacesRoot,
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
		workspacesRoot,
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
		workspacesRoot,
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

const settled = async () => {
	for (let i = 0; i < 30; i += 1) {
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
};

test("a session read that fails resolves stopped instead of rejecting", async () => {
	const lines: string[] = [];
	const end = await connectRemoteMachine({
		serverUrl: "http://127.0.0.1:9",
		cookie: "pupa_session=pss_present",
		machineName: "Desk",
		workspacesRoot: tempDir(),
		bindingDir: tempDir(),
		log: createLogger((line) => {
			lines.push(line);
		}),
		signal: new AbortController().signal,
		connect: async () => {
			throw new Error("should not connect");
		},
		fetch: async () => {
			throw new Error("offline");
		},
	});
	assert.equal(end, "stopped");
	assert.equal(
		lines.some((line) => line.includes("desktop.machine_stopped")),
		true,
	);
});

test("polls keep only the latest cookie, and a replaced token is not taken back", async () => {
	let cookie: string | undefined = "pupa_session=one";
	let calls = 0;
	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let refresh = () => {};
	const followed = followRemoteSignIn({
		leave: async () => {},
		readCookie: async () => cookie,
		watch: (onPoll) => {
			refresh = onPoll;
			return () => {};
		},
		log: createLogger(() => {}),
		now: () => 0,
		start: async () => {
			calls += 1;
			if (calls === 1) {
				await gate;
				return "replaced";
			}
			return "stopped";
		},
	});
	await settled();
	assert.equal(calls, 1);
	for (let i = 0; i < 100; i += 1) refresh();
	await settled();
	assert.equal(calls, 1);
	release();
	await settled();
	refresh();
	await settled();
	assert.equal(calls, 1);

	assert.equal(followed.reconnectNeeded(), false);
	assert.equal(followed.reconnect(), false);
	cookie = "pupa_session=two";
	refresh();
	await settled();
	assert.equal(calls, 2);
	await followed.stop();
});

test("a rejected token stays revoked until reconnect is confirmed", async () => {
	let calls = 0;
	const confirmed: boolean[] = [];
	let refresh = () => {};
	const followed = followRemoteSignIn({
		leave: async () => {},
		readCookie: async () => "pupa_session=one",
		watch: (onPoll) => {
			refresh = onPoll;
			return () => {};
		},
		log: createLogger(() => {}),
		now: () => 0,
		start: async (_cookie, _signal, confirmRevoked) => {
			calls += 1;
			confirmed.push(confirmRevoked === true);
			return calls === 1 ? "token-rejected" : "stopped";
		},
	});
	await settled();
	assert.equal(calls, 1);
	assert.deepEqual(confirmed, [false]);
	assert.equal(followed.reconnectNeeded(), true);
	refresh();
	await settled();
	assert.equal(calls, 1);
	assert.equal(followed.reconnect(), true);
	await settled();
	assert.deepEqual(confirmed, [false, true]);
	assert.equal(followed.reconnectNeeded(), false);
	assert.equal(followed.reconnect(), false);
	refresh();
	await settled();
	assert.equal(calls, 2);
	await followed.stop();
});

test("a stopped connection waits before using the same cookie again", async () => {
	let now = 0;
	let calls = 0;
	let refresh = () => {};
	const followed = followRemoteSignIn({
		leave: async () => {},
		readCookie: async () => "pupa_session=one",
		watch: (onPoll) => {
			refresh = onPoll;
			return () => {};
		},
		log: createLogger(() => {}),
		now: () => now,
		start: async () => {
			calls += 1;
			throw new Error("offline");
		},
	});
	await settled();
	assert.equal(calls, 1);
	refresh();
	await settled();
	assert.equal(calls, 1);
	now = 1000;
	refresh();
	await settled();
	assert.equal(calls, 2);
	await followed.stop();
});

test("token rejected revokes the saved machine and posts no new machine until confirm", async (t) => {
	const previous = process.env.DATABASE_URL;
	delete process.env.DATABASE_URL;
	t.after(() => {
		if (previous === undefined) delete process.env.DATABASE_URL;
		else process.env.DATABASE_URL = previous;
	});
	const pupa = await startPupa({
		runner: async () => {
			throw new Error("This agent must not run on the server.");
		},
	});
	const server = await listen(pupa.app);
	const ana = await setUpAdmin(pupa.app);
	const bindingDir = tempDir();
	const workspacesRoot = tempDir();
	t.after(async () => {
		server.close();
		await pupa.close();
	});
	let posts = 0;
	const fetchImpl: typeof fetch = async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		if (new URL(url).pathname === paths.machines && init?.method === "POST") {
			posts += 1;
		}
		return fetch(input, init);
	};
	let reject = true;
	const connect: Parameters<typeof connectRemoteMachine>[0]["connect"] =
		async () => (reject ? "token-rejected" : "stopped");
	const run = (confirmRevoked: boolean) =>
		connectRemoteMachine({
			serverUrl: server.url,
			cookie: ana.client.cookie ?? "",
			machineName: "Desk",
			workspacesRoot,
			bindingDir,
			log: createLogger(() => {}),
			signal: new AbortController().signal,
			connect,
			fetch: fetchImpl,
			confirmRevoked,
		});

	assert.equal(await run(false), "token-rejected");
	assert.equal(posts, 1);
	const [fileName] = readdirSync(bindingDir);
	assert.ok(fileName !== undefined);
	const file = join(bindingDir, fileName);
	const read = () =>
		JSON.parse(readFileSync(file, "utf8")) as {
			revoked: boolean;
			token: string;
		};
	const rejected = read();
	assert.equal(rejected.revoked, true);
	assert.match(rejected.token, /^pmt_/);

	assert.equal(await run(false), "revoked");
	assert.equal(posts, 1);
	assert.equal(read().token, rejected.token);

	reject = false;
	assert.equal(await run(true), "stopped");
	assert.equal(posts, 2);
	const replaced = read();
	assert.equal(replaced.revoked, false);
	assert.notEqual(replaced.token, rejected.token);
});

test("a cookie read that fails is logged and does not reject the watcher", async () => {
	const rejections: unknown[] = [];
	const onRejection = (error: unknown) => {
		rejections.push(error);
	};
	process.on("unhandledRejection", onRejection);
	const lines: string[] = [];
	let starts = 0;
	const followed = followRemoteSignIn({
		leave: async () => {},
		readCookie: async () => {
			throw new Error("jar unavailable");
		},
		watch: (refresh) => {
			refresh();
			return () => {};
		},
		log: createLogger((line) => {
			lines.push(line);
		}),
		start: async () => {
			starts += 1;
			return "stopped";
		},
	});
	await settled();
	process.off("unhandledRejection", onRejection);
	assert.equal(rejections.length, 0);
	assert.equal(starts, 0);
	assert.equal(
		lines.some((line) => line.includes("desktop.session_cookie_unreadable")),
		true,
	);
	await followed.stop();
});

test("a signed-out cookie waits before asking the service again", async () => {
	let now = 0;
	let calls = 0;
	let refresh = () => {};
	const followed = followRemoteSignIn({
		leave: async () => {},
		readCookie: async () => "pupa_session=stale",
		watch: (onPoll) => {
			refresh = onPoll;
			return () => {};
		},
		log: createLogger(() => {}),
		now: () => now,
		start: async () => {
			calls += 1;
			return "signed-out";
		},
	});
	await settled();
	assert.equal(calls, 1);
	refresh();
	await settled();
	assert.equal(calls, 1);
	now = 1000;
	refresh();
	await settled();
	assert.equal(calls, 2);
	await followed.stop();
});

test("quitting while this computer is being added does not add it again next time", async (t) => {
	const pupa = await startPupa();
	const added = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<void>();
	const server = await listen(pupa.app, async (request, env) => {
		if (
			request.method !== "POST" ||
			new URL(request.url).pathname !== paths.machines
		) {
			return undefined;
		}
		const response = await pupa.app.fetch(request, env);
		added.resolve();
		await answer.promise;
		return response;
	});
	t.after(async () => {
		server.close();
		await pupa.close();
	});
	const ana = await setUpAdmin(pupa.app);
	const bindingDir = tempDir();
	const connected: string[] = [];
	function open(signal: AbortSignal) {
		return connectRemoteMachine({
			serverUrl: server.url,
			cookie: ana.client.cookie ?? "",
			machineName: "Desk",
			workspacesRoot: tempDir(),
			bindingDir,
			log: createLogger(() => {}),
			signal,
			connect: async ({ token }) => {
				connected.push(token);
				return "stopped";
			},
		});
	}

	const quitting = new AbortController();
	const first = open(quitting.signal);
	await added.promise;
	quitting.abort();
	setTimeout(() => answer.resolve(), 50);
	assert.equal(await first, "stopped");
	assert.deepEqual(connected, []);

	assert.equal(await open(new AbortController().signal), "stopped");
	assert.equal(connected.length, 1);
	const { machines } = MachineList.parse(
		await json(await ana.client.get(paths.machines)),
	);
	assert.equal(machines.length, 1);
});

test("a server that never answers holds up quitting for three seconds", async (t) => {
	const pupa = await startPupa();
	const server = await listen(pupa.app);
	t.after(async () => {
		server.close();
		await pupa.close();
	});
	const ana = await setUpAdmin(pupa.app);
	const asked = Promise.withResolvers<AbortSignal>();
	const quitting = new AbortController();
	const end = connectRemoteMachine({
		serverUrl: server.url,
		cookie: ana.client.cookie ?? "",
		machineName: "Desk",
		workspacesRoot: tempDir(),
		bindingDir: tempDir(),
		log: createLogger(() => {}),
		signal: quitting.signal,
		connect: async () => {
			throw new Error("a computer without a token must not connect");
		},
		fetch: async (input, init) => {
			const signal = init?.signal;
			if (init?.method !== "POST" || !signal) return fetch(input, init);
			asked.resolve(signal);
			return new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason));
			});
		},
	});
	const request = await asked.promise;
	t.mock.timers.enable({ apis: ["setTimeout"] });
	quitting.abort();
	t.mock.timers.tick(2999);
	assert.equal(request.aborted, false);
	t.mock.timers.tick(1);
	assert.equal(await end, "stopped");
});
