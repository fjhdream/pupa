import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runAcpSession } from "./acp.ts";
import { runCommand } from "./command.ts";

const dir = mkdtempSync(join(realpathSync(tmpdir()), "pupa-child-process-"));
const started = new Set<number>();
test.after(() => {
	for (const pid of started) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// It has ended, as it should.
		}
	}
	rmSync(dir, { recursive: true, force: true });
});

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

// Makes a run that never ends fail its own test instead of the whole file.
async function endsInTime<T>(run: Promise<T>): Promise<T> {
	const limit = Promise.withResolvers<never>();
	const timer = setTimeout(
		() => limit.reject(new Error("The run did not end.")),
		20_000,
	);
	try {
		return await Promise.race([run, limit.promise]);
	} finally {
		clearTimeout(timer);
	}
}

const ignoreSigterm = `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`;

// Starts a program that runs on in a process group of its own and holds the
// starter's output open. Its pid is in `helper.pid`.
const leaveHelper = `
	const helper = require("node:child_process").spawn(
		process.execPath,
		["-e", "setTimeout(() => {}, 60_000)"],
		{ detached: true, stdio: ["ignore", "inherit", "ignore"] },
	);
	helper.unref();
`;

async function runScript(
	script: string,
	onLine: (line: string, stop: () => void) => void,
) {
	const controller = new AbortController();
	return await endsInTime(
		runCommand({
			command: process.execPath,
			args: ["-e", script],
			cwd: dir,
			input: "",
			signal: controller.signal,
			childrenDir: dir,
			onLine: (line) => onLine(line, () => controller.abort()),
		}),
	);
}

test("a stopped command that ignores SIGTERM is killed, and its run ends", async () => {
	let pid = 0;
	const outcome = await runScript(
		`${ignoreSigterm} console.log(process.pid);`,
		(line, stop) => {
			pid = Number(line);
			started.add(pid);
			stop();
		},
	);
	assert.ok(pid > 0);
	assert.equal(outcome.code, null);
	assert.equal(isAlive(pid), false);
});

test("a stopped run ends only after what its command started has", async () => {
	let pid = 0;
	await runScript(
		`
			const child = require("node:child_process").spawn(
				process.execPath,
				["-e", ${JSON.stringify(`${ignoreSigterm} process.send("ready");`)}],
				{ stdio: ["ignore", "ignore", "ignore", "ipc"] },
			);
			child.once("message", () => console.log(child.pid));
		`,
		(line, stop) => {
			pid = Number(line);
			started.add(pid);
			stop();
		},
	);
	assert.ok(pid > 0);
	assert.equal(isAlive(pid), false);
});

test("a helper that holds the output open does not hold up the run, and no output is lost", async () => {
	const lines: string[] = [];
	const outcome = await runScript(
		`
			${leaveHelper}
			console.log(helper.pid);
			for (let index = 0; index < 5_000; index += 1) console.log("line " + index);
			process.stdout.write("last");
		`,
		(line) => {
			if (lines.length === 0) started.add(Number(line));
			lines.push(line);
		},
	);
	assert.equal(outcome.code, 0);
	assert.equal(lines.length, 5_002);
	assert.equal(lines.at(-1), "last");
});

// An ACP agent that answers everything but the prompt, and shows its own pid
// as a tool step once it has one.
function acpAgent({
	onStart = "",
	onPrompt = "",
}: {
	onStart?: string;
	onPrompt?: string;
}): string {
	return `
		const { writeFileSync } = require("node:fs");
		const lines = require("node:readline").createInterface({ input: process.stdin });
		function send(message) {
			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
		}
		function update(update) {
			send({ method: "session/update", params: { sessionId: "s-1", update } });
		}
		${onStart}
		lines.on("line", (line) => {
			const { id, method } = JSON.parse(line);
			if (method === "initialize") send({ id, result: { protocolVersion: 1 } });
			if (method === "session/new") send({ id, result: { sessionId: "s-1" } });
			if (method === "session/prompt") {
				update({ sessionUpdate: "tool_call", toolCallId: "pid", name: String(process.pid) });
				${onPrompt}
			}
		});
	`;
}

async function runAgent(
	script: string,
	onPid: (pid: number, cancel: () => void) => void,
) {
	const controller = new AbortController();
	return await endsInTime(
		runAcpSession({
			program: "Test ACP",
			command: process.execPath,
			args: ["-e", script],
			cwd: dir,
			signal: controller.signal,
			childrenDir: dir,
			prompt: [{ type: "text", text: "Hi" }],
			emit: (step) => {
				if (step.kind !== "tool") return;
				const pid = Number(step.tool);
				started.add(pid);
				onPid(pid, () => controller.abort(new Error("user cancelled")));
			},
		}),
	);
}

test("a cancelled ACP session ends only after its agent has", async () => {
	const late = join(dir, "late.txt");
	let pid = 0;
	await assert.rejects(
		runAgent(
			acpAgent({
				onStart: `process.on("SIGTERM", () => {
					setTimeout(() => {
						writeFileSync(${JSON.stringify(late)}, "");
						process.exit(0);
					}, 300);
				});`,
			}),
			(agentPid, cancel) => {
				pid = agentPid;
				cancel();
			},
		),
		/user cancelled/,
	);
	assert.ok(pid > 0);
	assert.equal(existsSync(late), true);
	assert.equal(isAlive(pid), false);
});

test("a cancelled ACP agent that ignores SIGTERM is killed", async () => {
	let pid = 0;
	await assert.rejects(
		runAgent(acpAgent({ onStart: ignoreSigterm }), (agentPid, cancel) => {
			pid = agentPid;
			cancel();
		}),
		/user cancelled/,
	);
	assert.ok(pid > 0);
	assert.equal(isAlive(pid), false);
});

test("an ACP session that finished waits for its agent to exit", async () => {
	const saved = join(dir, "saved.txt");
	const { reply } = await runAgent(
		acpAgent({
			onStart: `lines.on("close", () => {
				setTimeout(() => writeFileSync(${JSON.stringify(saved)}, ""), 200);
			});`,
			onPrompt: `
				update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
				send({ id, result: { stopReason: "end_turn" } });
			`,
		}),
		() => {},
	);
	assert.equal(reply, "done");
	assert.equal(existsSync(saved), true);
});

test("an ACP agent that exits early ends its session, even when a helper holds the output open", async () => {
	await assert.rejects(
		runAgent(
			acpAgent({
				onPrompt: `
					${leaveHelper}
					update({ sessionUpdate: "tool_call", toolCallId: "helper", name: String(helper.pid) });
					console.error("out of memory");
					process.exitCode = 3;
					lines.close();
					process.stdin.destroy();
				`,
			}),
			() => {},
		),
		/Test ACP 退出了，没有完成会话。（退出码 3）\nout of memory/,
	);
});
