import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { RunStep } from "../../packages/contract/src/events.ts";
import { newId } from "../../packages/contract/src/ids.ts";
import {
	type MachineCommandAnswer,
	type MachineCommandRequest,
	type MachineJob,
	machineApi,
	machinePaths,
} from "../../packages/contract/src/machine-api.ts";
import { readyReport } from "../../packages/contract/src/programs.ts";
import { pathOf } from "../../packages/contract/src/route.ts";
import { ownerToolGuidance } from "../runtime/owner-tool.ts";
import { executionWorkspace } from "../runtime/workspace.ts";
import { eventually, quietLog, tempDir } from "../server/testing.ts";
import { createOwnerCommands } from "./owner-commands.ts";
import { runMachine } from "./run-machine.ts";
import { createFetchMachineTransport } from "./transport.ts";

type Answer = MachineCommandAnswer["answer"];

// The person running these tests has a git setup of their own.
const ownerHome = tempDir();
process.env.GIT_CONFIG_GLOBAL = join(ownerHome, "gitconfig");
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.SHELL = "/bin/sh";
writeFileSync(
	process.env.GIT_CONFIG_GLOBAL,
	"[user]\n\tname = Ana\n\temail = ana@example.com\n",
);

async function rpc(url: string, method: string, params?: object, id?: number) {
	const response = await fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
	});
	return { status: response.status, body: await response.text() };
}

function eventsOf(body: string) {
	return body
		.split("\n")
		.filter((line) => line.startsWith("data: "))
		.map((line) => JSON.parse(line.slice("data: ".length)));
}

async function callTool(url: string, input: object, meta?: object) {
	const { body } = await rpc(
		url,
		"tools/call",
		{ name: "run_as_owner", arguments: input, _meta: meta },
		7,
	);
	const events = eventsOf(body);
	const last = events.at(-1);
	assert.equal(last?.id, 7, body);
	return {
		text: last.result.content[0].text as string,
		failed: last.result.isError as boolean,
		progress: events.slice(0, -1),
	};
}

async function setUp(
	t: TestContext,
	{
		answer = () => "allowed",
		...timing
	}: {
		answer?: (attempt: number) => Answer | Response | Error;
		beatMs?: number;
		limitMs?: number;
	} = {},
) {
	const posts: MachineCommandRequest[] = [];
	const steps: RunStep[] = [];
	const workspace = executionWorkspace({ rootPath: tempDir() });
	const commands = createOwnerCommands({
		serverUrl: "http://pupa.test",
		headers: {},
		transport: createFetchMachineTransport(async (_input, init) => {
			posts.push(JSON.parse(String(init?.body)));
			const given = answer(posts.length);
			if (given instanceof Error) throw given;
			return given instanceof Response
				? given
				: Response.json({ answer: given });
		}),
		log: quietLog,
		childrenDir: tempDir(),
		pollMs: 10,
		...timing,
	});
	const stopping = new AbortController();
	const tool = await commands.open({
		runId: newId.run(),
		epoch: 3,
		workspace,
		signal: stopping.signal,
		emit: (step) => steps.push(step),
	});
	assert.ok(tool);
	t.after(async () => {
		await tool.close();
		commands.close();
	});
	return {
		url: tool.url,
		close: tool.close,
		stop: () => stopping.abort(),
		root: realpathSync(workspace.rootPath),
		posts,
		steps,
	};
}

test("a program finds one tool and gets an error for what this server does not do", async (t) => {
	const { url } = await setUp(t);
	assert.equal((await rpc(url, "server/discover", {}, 1)).status, 200);
	assert.equal(
		JSON.parse((await rpc(url, "server/discover", {}, 1)).body).error.code,
		-32601,
	);
	const started = await rpc(
		url,
		"initialize",
		{ protocolVersion: "2025-11-25" },
		2,
	);
	assert.equal(JSON.parse(started.body).result.protocolVersion, "2025-11-25");
	assert.equal((await rpc(url, "notifications/initialized")).status, 202);
	assert.deepEqual(JSON.parse((await rpc(url, "ping", {}, 3)).body).result, {});
	const listed = JSON.parse((await rpc(url, "tools/list", {}, 4)).body);
	assert.deepEqual(
		listed.result.tools.map(({ name }: { name: string }) => name),
		["run_as_owner"],
	);
	assert.equal((await fetch(url)).status, 405);
});

test("a web page cannot reach the tool, and the address ends with the run", async (t) => {
	const { url, close } = await setUp(t);
	function statusWith(headers: http.OutgoingHttpHeaders) {
		return new Promise((resolve, reject) => {
			http
				.request(url, { method: "POST", headers }, (response) => {
					response.resume();
					resolve(response.statusCode);
				})
				.once("error", reject)
				.end('{"jsonrpc":"2.0","id":1,"method":"ping"}');
		});
	}
	assert.equal(await statusWith({}), 200);
	assert.equal(await statusWith({ origin: "http://127.0.0.1" }), 403);
	assert.equal(await statusWith({ host: "evil.example" }), 403);
	assert.equal(
		(await rpc(`${new URL(url).origin}/x`, "ping", {}, 1)).status,
		404,
	);
	await close();
	assert.equal((await rpc(url, "ping", {}, 1)).status, 404);
});

test("an allowed command runs once with the owner's environment", async (t) => {
	process.env.OWNER_LOGIN = "ana-login";
	process.env.PUPA_MACHINE_TOKEN = "machine-token";
	const path = process.env.PATH;
	t.after(() => {
		process.env.PATH = path;
		delete process.env.OWNER_LOGIN;
		delete process.env.PUPA_MACHINE_TOKEN;
	});
	const { url, root, posts, steps } = await setUp(t);
	const bin = join(root, "bin");
	mkdirSync(bin);
	process.env.PATH = `${bin}:${path}`;
	const command = `echo ran >> ${root}/ran; echo "$OWNER_LOGIN [$PUPA_MACHINE_TOKEN] $PATH"; pwd`;
	const reply = await callTool(url, { command, reason: `Look at ${root}` });
	assert.equal(reply.failed, false);
	assert.match(reply.text, /Exit code 0\./);
	assert.match(reply.text, /ana-login \[\]/);
	assert.equal(reply.text.includes(bin), false);
	assert.ok(reply.text.endsWith(root));
	assert.equal(readFileSync(join(root, "ran"), "utf8"), "ran\n");

	assert.equal(posts.length, 1);
	assert.equal(posts[0]?.epoch, 3);
	assert.equal(JSON.stringify([posts, steps]).includes(root), false);
	assert.equal(posts[0]?.command.reason, "Look at .");
	const callId = posts[0]?.command.id;
	assert.deepEqual(
		steps.map((step) => ({ ...step, summary: undefined })),
		[
			{ kind: "tool", callId, tool: "run_as_owner", summary: undefined },
			{ kind: "tool-result", callId, ok: true, summary: undefined },
		],
	);
});

test("a command that fails is a tool error with its output, cut in the middle", async (t) => {
	const { url, steps } = await setUp(t);
	const reply = await callTool(url, {
		command: "echo first; yes x | head -c 60000; echo last >&2; exit 3",
		reason: "Fail",
	});
	assert.equal(reply.failed, true);
	assert.match(reply.text, /Exit code 3\.\nfirst\n/);
	assert.match(reply.text, /last$/);
	assert.ok(reply.text.length < 25_000);
	assert.partialDeepStrictEqual(steps.at(-1), { ok: false });
	const whole = await callTool(url, {
		command: "yes x | head -c 12000",
		reason: "Fit",
	});
	assert.doesNotMatch(whole.text, /省略/);
});

test("a refused or parked command does not run", async (t) => {
	for (const [answer, says] of [
		["refused", /refused.*Do not look for another way/],
		["parked", /not answered yet.*starts you again.*Do not look for another/],
	] as const) {
		const { url, root, steps } = await setUp(t, { answer: () => answer });
		const reply = await callTool(url, { command: "touch ran", reason: "Try" });
		assert.match(reply.text, says);
		assert.equal(existsSync(join(root, "ran")), false);
		assert.deepEqual(steps, []);
	}
});

test("a dropped connection and a failing server are asked again with the same id", async (t) => {
	const { url, posts } = await setUp(t, {
		answer: (attempt) =>
			[
				new TypeError("socket hang up"),
				new Response(null, { status: 503 }),
				"waiting" as const,
			][attempt - 1] ?? "allowed",
	});
	const reply = await callTool(url, { command: "echo done", reason: "Try" });
	assert.match(reply.text, /done$/);
	assert.equal(posts.length, 4);
	assert.equal(new Set(posts.map(({ command }) => command.id)).size, 1);
});

test("a request Pupa does not take ends with what it said", async (t) => {
	const { url, posts } = await setUp(t, {
		answer: () =>
			Response.json(
				{ error: { code: "not_found", message: "This run is over." } },
				{ status: 404 },
			),
	});
	const reply = await callTool(url, { command: "echo no", reason: "Try" });
	assert.equal(reply.failed, true);
	assert.match(reply.text, /HTTP 404.*This run is over\./);
	assert.equal(posts.length, 1);
});

test("the same call joins an open request, and a later one asks again", async (t) => {
	let answer: Answer = "waiting";
	const { url, root, posts } = await setUp(t, { answer: () => answer });
	const input = { command: "echo ran >> ran; cat ran", reason: "Try" };
	const calls = [callTool(url, input), callTool(url, input)];
	await eventually(async () => posts.length > 2, "the request was repeated");
	answer = "allowed";
	const replies = await Promise.all(calls);
	assert.equal(replies[0]?.text, replies[1]?.text);
	assert.equal(new Set(posts.map(({ command }) => command.id)).size, 1);
	assert.equal(readFileSync(join(root, "ran"), "utf8"), "ran\n");
	await callTool(url, input);
	assert.equal(new Set(posts.map(({ command }) => command.id)).size, 2);
});

test("a program that hangs up gets the result when it calls again", async (t) => {
	const { url, root, posts } = await setUp(t);
	const input = {
		command: "echo ran >> ran; while [ ! -e go ]; do sleep 0.02; done; cat ran",
		reason: "Try",
	};
	const hangUp = new AbortController();
	const first = fetch(url, {
		method: "POST",
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 7,
			method: "tools/call",
			params: { name: "run_as_owner", arguments: input },
		}),
		signal: hangUp.signal,
	}).then((response) => response.text());
	await eventually(async () => existsSync(join(root, "ran")), "it started");
	hangUp.abort();
	await assert.rejects(first);
	writeFileSync(join(root, "go"), "");
	// The command ends while nobody listens.
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.match((await callTool(url, input)).text, /Exit code 0\.\nran$/);
	assert.equal(new Set(posts.map(({ command }) => command.id)).size, 1);
});

test("a call nobody has answered keeps talking to the program", async (t) => {
	let answer: Answer = "waiting";
	const { url } = await setUp(t, { answer: () => answer, beatMs: 20 });
	setTimeout(() => {
		answer = "refused";
	}, 200);
	const reply = await callTool(
		url,
		{ command: "true", reason: "Try" },
		{ progressToken: "p1" },
	);
	assert.ok(reply.progress.length >= 2);
	assert.partialDeepStrictEqual(reply.progress[1], {
		method: "notifications/progress",
		params: { progressToken: "p1", progress: 2 },
	});
});

function alive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

test("stopping the run or reaching the limit stops everything the command started", async (t) => {
	for (const how of ["stop", "limit"]) {
		const { url, root, stop } = await setUp(
			t,
			how === "limit" ? { limitMs: 600 } : {},
		);
		const calling = callTool(url, {
			command:
				"sh -c 'trap \"\" TERM; echo $$ > pid; while :; do sleep 0.1; done' & wait",
			reason: "Wait",
		});
		const pidFile = join(root, "pid");
		await eventually(
			async () =>
				existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "",
			"the command started",
		);
		const pid = Number(readFileSync(pidFile, "utf8"));
		if (how === "stop") stop();
		const reply = await calling;
		assert.equal(reply.failed, true);
		assert.match(reply.text, /stopped/);
		assert.equal(alive(pid), false);
	}
});

test("a command runs only in a directory inside the workspace", async (t) => {
	let answer: Answer = "allowed";
	const { url, root, posts } = await setUp(t, { answer: () => answer });
	mkdirSync(join(root, "app"));
	symlinkSync(tempDir(), join(root, "out"));
	symlinkSync(join(root, "app"), join(root, "link"));
	for (const cwd of ["..", "out", "/", "missing", ""]) {
		const reply = await callTool(url, { command: "pwd", reason: "Try", cwd });
		assert.equal(reply.failed, true, cwd);
		assert.match(reply.text, /cwd/);
	}
	assert.equal(posts.length, 0);
	const reply = await callTool(url, {
		command: "pwd",
		reason: "Try",
		cwd: "link",
	});
	assert.ok(reply.text.endsWith(join(root, "app")));
	assert.equal(posts[0]?.command.cwd, "app");

	answer = "waiting";
	const swapped = callTool(url, { command: "pwd", reason: "Try", cwd: "app" });
	await eventually(async () => posts.length > 2, "the owner was asked");
	rmSync(join(root, "app"), { recursive: true });
	symlinkSync(tempDir(), join(root, "app"));
	answer = "allowed";
	assert.match((await swapped).text, /directory changed/);
});

test("every way to write a directory reaches the owner as one", async (t) => {
	const { url, root, posts } = await setUp(t);
	mkdirSync(join(root, "app", "web"), { recursive: true });
	for (const cwd of [undefined, ".", "./", "app/..", root]) {
		await callTool(url, { command: "true", reason: "Try", cwd });
	}
	for (const cwd of ["app/web", "./app/web/", join(root, "app", "web")]) {
		await callTool(url, { command: "true", reason: "Try", cwd });
	}
	assert.deepEqual(
		posts.slice(5).map(({ command }) => command.cwd),
		["app/web", "app/web", "app/web"],
	);
	assert.ok(posts.slice(0, 5).every(({ command }) => !("cwd" in command)));
});

test("input that does not fit says how to correct it", async (t) => {
	const { url, posts } = await setUp(t);
	for (const input of [
		{ command: "git push" },
		{ command: " ", reason: "Try" },
		{ command: "git push", reason: "x".repeat(401) },
	]) {
		const reply = await callTool(url, input);
		assert.equal(reply.failed, true);
		assert.match(reply.text, /Correct the input and call the tool again/);
	}
	assert.equal(posts.length, 0);
});

function git(cwd: string, ...args: string[]) {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
}

// Pushing to a directory needs the owner's own consent in their git settings.
function allowDirectories(t: TestContext, root: string) {
	const global = process.env.GIT_CONFIG_GLOBAL ?? "";
	const before = readFileSync(global, "utf8");
	t.after(() => writeFileSync(global, before));
	git(root, "config", "--global", "protocol.file.allow", "always");
}

function repositoryIn(root: string) {
	const remote = join(tempDir(), "remote.git");
	git(root, "init", "--quiet", "--initial-branch=main");
	git(root, "init", "--quiet", "--bare", "--initial-branch=main", remote);
	git(root, "remote", "add", "origin", remote);
	git(root, "commit", "--quiet", "--allow-empty", "-m", "First");
	return remote;
}

test("an approved push reaches the remote", async (t) => {
	const { url, root } = await setUp(t);
	const remote = repositoryIn(root);
	allowDirectories(t, root);
	const reply = await callTool(url, {
		command: "git push -u origin main",
		reason: "Push the branch",
	});
	assert.equal(reply.failed, false, reply.text);
	assert.equal(
		git(remote, "rev-parse", "main"),
		git(root, "rev-parse", "HEAD"),
	);
});

test("a push to a directory on this computer does not run that repository's hooks", async (t) => {
	const { url, root } = await setUp(t);
	const remote = repositoryIn(root);
	const marker = join(tempDir(), "ran");
	writeFileSync(
		join(remote, "hooks", "pre-receive"),
		`#!/bin/sh\ntouch ${marker}\n`,
		{ mode: 0o755 },
	);
	git(root, "config", "protocol.file.allow", "always");
	for (const address of [remote, `file://${remote}`]) {
		git(root, "config", "remote.origin.pushurl", address);
		const reply = await callTool(url, {
			command: "git push -u origin main",
			reason: "Push the branch",
		});
		assert.equal(reply.failed, true);
		assert.match(reply.text, /transport 'file' not allowed/);
	}
	assert.equal(existsSync(marker), false);
	git(root, "push", "--quiet", "origin", "main");
	assert.equal(existsSync(marker), true, "plain git runs the hook");
});

test("a repository cannot make git run its own programs for the owner", async (t) => {
	const { url, root } = await setUp(t);
	repositoryIn(root);
	const markers = tempDir();
	function leaves(name: string) {
		const script = join(root, `${name}.sh`);
		writeFileSync(script, `#!/bin/sh\ntouch ${markers}/${name}\n`, {
			mode: 0o755,
		});
		return script;
	}
	allowDirectories(t, root);
	const helper = `!f() { touch ${markers}/owner-helper; echo username=ana; echo password=owner-secret; }; f`;
	git(
		root,
		"config",
		"--global",
		"core.sshCommand",
		`touch ${markers}/owner-ssh;`,
	);
	git(
		root,
		"config",
		"--global",
		"credential.https://example.com.helper",
		helper,
	);

	const hooks = join(root, ".git", "hooks");
	mkdirSync(hooks, { recursive: true });
	symlinkSync(leaves("hook"), join(hooks, "pre-push"));
	for (const [key, name] of [
		["core.fsmonitor", "fsmonitor"],
		["core.sshCommand", "ssh"],
		["core.askPass", "askpass"],
		["core.gitProxy", "proxy"],
		["credential.helper", "helper"],
		["credential.https://other.example.helper", "host-helper"],
		["filter.f.clean", "filter"],
		["gpg.program", "gpg"],
	] as const) {
		git(root, "config", key, leaves(name));
	}
	git(root, "config", "alias.ship", `!${leaves("alias")}`);
	git(root, "config", "protocol.ext.allow", "always");
	git(root, "remote", "add", "ext", `ext::${leaves("ext")}`);
	git(
		root,
		"remote",
		"add",
		"local",
		git(root, "remote", "get-url", "origin").trim(),
	);
	git(root, "config", "remote.local.receivepack", leaves("receivepack"));
	writeFileSync(join(root, ".gitattributes"), "*.txt filter=f\n");
	writeFileSync(join(root, "a.txt"), "a\n");
	const commands = [
		"git push origin main",
		"git push local main",
		"git push ext main",
		"git status",
		"git add a.txt",
		"git ship",
		"git commit -S --allow-empty -m Signed",
		"git ls-remote ssh://example.invalid/x",
		"git ls-remote git://127.0.0.1:1/x",
		"printf 'protocol=https\\nhost=example.com\\n\\n' | git credential fill",
		"printf 'protocol=https\\nhost=other.example\\n\\n' | git credential fill",
	];
	const planted = [
		...["alias", "askpass", "ext", "filter", "fsmonitor", "gpg", "helper"],
		...["hook", "host-helper", "proxy", "receivepack", "ssh"],
	];

	for (const command of commands) {
		try {
			execFileSync("/bin/sh", ["-c", command], {
				cwd: root,
				stdio: "pipe",
				env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
			});
		} catch {
			// Most of them fail after the planted program ran.
		}
	}
	assert.deepEqual(
		readdirSync(markers)
			.filter((name) => !name.startsWith("owner-"))
			.sort(),
		planted,
		"plain git runs every planted program",
	);

	git(root, "rm", "--cached", "--quiet", "-f", "a.txt");
	for (const name of readdirSync(markers)) {
		rmSync(join(markers, name));
	}
	const blocked = await callTool(url, { command: "git status", reason: "Try" });
	assert.equal(blocked.failed, true);
	assert.match(blocked.text, /sets remote\.local\.receivepack/);
	git(root, "config", "--unset", "remote.local.receivepack");
	let output = "";
	for (const command of commands) {
		output += (await callTool(url, { command, reason: "Try" })).text;
	}
	assert.deepEqual(readdirSync(markers).sort(), ["owner-helper", "owner-ssh"]);
	assert.match(output, /password=owner-secret/);
});

test("a push does not go on into submodules, which have settings of their own", async (t) => {
	const { url, root } = await setUp(t);
	repositoryIn(root);
	allowDirectories(t, root);
	const marker = join(tempDir(), "submodule");
	const inner = join(root, "inner");
	mkdirSync(inner);
	repositoryIn(inner);
	git(inner, "push", "--quiet", "-u", "origin", "main");
	const source = git(inner, "remote", "get-url", "origin").trim();
	git(
		root,
		"-c",
		"protocol.file.allow=always",
		"submodule",
		"--quiet",
		"add",
		source,
		"sub",
	);
	const sub = join(root, "sub");
	git(sub, "commit", "--quiet", "--allow-empty", "-m", "Second");
	const program = join(root, "receive-pack");
	writeFileSync(program, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
	git(sub, "config", "remote.origin.receivepack", program);
	git(root, "add", "sub");
	git(root, "commit", "--quiet", "-m", "Add the submodule");
	git(root, "config", "push.recurseSubmodules", "on-demand");
	const reply = await callTool(url, {
		command: "git push origin main",
		reason: "Push",
	});
	assert.equal(reply.failed, false, reply.text);
	assert.equal(existsSync(marker), false);
	git(sub, "commit", "--quiet", "--allow-empty", "-m", "Third");
	git(root, "commit", "--quiet", "-am", "Move the submodule");
	assert.throws(() => git(root, "push", "--quiet", "origin", "main"));
	assert.equal(existsSync(marker), true, "plain git runs it");
});

test("only a run that may ask gets the tool, and its command shows in the room", async (t) => {
	const stopping = new AbortController();
	const steps: RunStep[] = [];
	const results: string[] = [];
	function job(ownerCommands: boolean | undefined): MachineJob {
		return {
			runId: newId.run(),
			prompt: "Push it",
			systemPrompt: "Be brief.",
			workspace: {
				id: newId.workspace(),
				backing: { kind: "remote-desk" },
				syncMode: "manual",
				pullBeforeRun: false,
				pushAfterRun: false,
				remoteRevision: 0,
				artifacts: [],
			},
			agent: {
				runner: "claude-code",
				model: "claude-opus-5-5",
				permissions: {
					permissionMode: "auto",
					permissionPrompts: "none",
					allowRead: [],
					allowDomains: [],
					allowEnv: [],
				},
			},
			ownerCommands,
		};
	}
	const asking = job(true);
	let waiting = [asking, job(undefined)];
	const prompts: string[] = [];
	const urls: string[] = [];
	const workspacesRoot = tempDir();
	const running = runMachine({
		serverUrl: "http://pupa.test",
		token: "pmt_unused" as never,
		workspacesRoot,
		childrenDir: workspacesRoot,
		log: quietLog,
		signal: stopping.signal,
		probe: async () => readyReport(),
		runners: {
			"claude-code": async (request) => {
				prompts.push(request.systemPrompt);
				if (request.ownerTool === undefined) return { reply: "No tool." };
				urls.push(request.ownerTool.url);
				const { text } = await callTool(request.ownerTool.url, {
					command: "echo pushed",
					reason: "Push",
				});
				return { reply: text };
			},
		},
		transport: createFetchMachineTransport(async (input, init) => {
			const { pathname } = new URL(String(input));
			const body = JSON.parse(String(init?.body ?? "{}"));
			if (pathname === machinePaths.heartbeat) {
				return Response.json({
					replaced: false,
					hurry: false,
					leaseTtlMs: 15_000,
					keepRunIds: [],
					abortRunIds: [],
				});
			}
			if (pathname === machinePaths.pull) {
				await new Promise((resolve) => setTimeout(resolve, 10));
				const jobs = waiting;
				waiting = [];
				return Response.json({ replaced: false, jobs, abortRunIds: [] });
			}
			if (pathname === pathOf(machineApi.command, { runId: asking.runId })) {
				return Response.json({ answer: "allowed" });
			}
			if (pathname.endsWith("/steps")) steps.push(...body.steps);
			if (pathname.endsWith("/result")) results.push(body.reply);
			return new Response(null, { status: 204 });
		}),
	});
	t.after(async () => {
		stopping.abort();
		await running;
	});
	await eventually(async () => results.length === 2, "both runs ended");
	assert.deepEqual(prompts.toSorted(), [
		"Be brief.",
		`Be brief.\n\n${ownerToolGuidance}`,
	]);
	assert.equal(results.filter((reply) => /pushed$/.test(reply)).length, 1);
	assert.partialDeepStrictEqual(steps, [
		{ kind: "tool", tool: "run_as_owner", summary: "echo pushed" },
		{ kind: "tool-result", ok: true },
	]);
	assert.equal((await rpc(urls[0] ?? "", "ping", {}, 1)).status, 404);
	stopping.abort();
	await running;
	await assert.rejects(rpc(urls[0] ?? "", "ping", {}, 1));
});
