import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownerToolName, ownerToolServer } from "../src/runtime/owner-tool.ts";
import { e2e } from "./contract.ts";

type Answer = {
	argv: readonly string[];
	stdout: readonly string[];
	stderr?: readonly string[];
	code?: number;
	writes?: { name: string; text: string };
};

const codexRun = [
	{ type: "thread.started", thread_id: "e2e-thread" },
	{ type: "turn.started" },
	{
		type: "item.started",
		item: {
			id: "item_0",
			type: "command_execution",
			command: "ls",
			status: "in_progress",
		},
	},
	{
		type: "item.completed",
		item: {
			id: "item_0",
			type: "command_execution",
			command: "ls",
			status: "completed",
			exit_code: 0,
		},
	},
	{
		type: "item.completed",
		item: {
			id: "item_1",
			type: "file_change",
			changes: [{ path: e2e.machineFile.name, kind: "add" }],
			status: "completed",
		},
	},
	{
		type: "item.completed",
		item: { id: "item_2", type: "agent_message", text: e2e.machineReply },
	},
	{ type: "turn.completed" },
];

export const fakePrograms = {
	claude: [
		{ argv: ["--version"], stdout: ["2.1.295 (Claude Code)"] },
		{
			argv: ["auth", "status"],
			stdout: [JSON.stringify({ loggedIn: true, authMethod: "claude.ai" })],
		},
	],
	codex: [
		{ argv: ["--version"], stdout: ["codex-cli 0.98.0"] },
		{ argv: ["login", "status"], stdout: ["Logged in using ChatGPT"] },
		{
			argv: ["debug", "models"],
			stdout: [
				JSON.stringify({
					models: [
						{ slug: "gpt-6.3-astra", visibility: "list", priority: 1 },
						{ slug: "gpt-7-test", visibility: "list", priority: 2 },
						{ slug: "gpt-6.2-sol", visibility: "hide", priority: 3 },
					],
				}),
			],
		},
		{
			argv: ["exec", "--json"],
			stdout: codexRun.map((line) => JSON.stringify(line)),
			writes: e2e.machineFile,
		},
	],
	grok: [
		{ argv: ["--version"], stdout: ["grok 1.0.106 (e2e)"] },
		process.env.PUPA_E2E_CURSOR_LOGGED_IN === "1"
			? {
					argv: ["models"],
					stdout: [
						"You are logged in with grok.com.",
						"Available models:",
						"  * grok-4.7 (default)",
						"  - grok-4.7-build-fast",
					],
				}
			: { argv: ["models"], stdout: ["You are not authenticated."], code: 0 },
	],
	agy: [
		{ argv: ["--version"], stdout: ["1.5.20"] },
		process.env.PUPA_E2E_AGY_READY === "1"
			? {
					argv: ["models"],
					stdout: [
						"gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)",
						"gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
						"gemini-pro-orchestrator\tOrchestrator (Carbon)",
						"claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
						"claude-opus-5-5-high\tClaude Opus 5.5 (High)",
					],
				}
			: {
					argv: ["models"],
					stdout: [],
					stderr: ["Please sign in to view available models"],
					code: 1,
				},
		{
			argv: ["--output-format", "stream-json"],
			stdout: [
				JSON.stringify({
					event: "result",
					result: { status: "SUCCESS", response: e2e.machineReply },
				}),
			],
		},
	],
} satisfies Record<string, readonly Answer[]>;

const containsRun = (argv: readonly string[], run: readonly string[]) =>
	argv.some((_, at) => run.every((word, offset) => argv[at + offset] === word));

const codexLines = (
	changes: readonly string[],
	reply: string,
	command = "ls",
) => [
	{ type: "thread.started", thread_id: "e2e-thread" },
	{ type: "turn.started" },
	{
		type: "item.started",
		item: {
			id: "item_0",
			type: "command_execution",
			command,
			status: "in_progress",
		},
	},
	{
		type: "item.completed",
		item: {
			id: "item_0",
			type: "command_execution",
			command,
			status: "completed",
			exit_code: 0,
		},
	},
	...(changes.length === 0
		? []
		: [
				{
					type: "item.completed",
					item: {
						id: "item_1",
						type: "file_change",
						changes: changes.map((path) => ({ path, kind: "add" })),
						status: "completed",
					},
				},
			]),
	{
		type: "item.completed",
		item: { id: "item_2", type: "agent_message", text: reply },
	},
	{ type: "turn.completed" },
];

const emitCodex = (events: readonly unknown[], code = 0) => {
	process.stdout.write(
		events.map((event) => `${JSON.stringify(event)}\n`).join(""),
	);
	process.exitCode = code;
};

const runDynamicCodex = (cwd: string, prompt: string): boolean => {
	const requestText = prompt.split("Request to act on:").at(-1) ?? "";
	if (requestText.includes(e2e.collabDraftTrigger)) {
		const outboxDir = join(cwd, "outbox");
		mkdirSync(outboxDir, { recursive: true });
		if (requestText.includes(e2e.collabSelfSyncTrigger)) {
			writeFileSync(
				join(cwd, "self-sync-desk.txt"),
				"Desk updated before autonomous sync\n",
			);
			writeFileSync(
				join(outboxDir, e2e.collabSelfSyncNoteName),
				e2e.collabSelfSyncNoteText,
			);
			const reply = [
				`已写入 ${e2e.collabSelfSyncNoteName} 并触发自主同步。`,
				"```pupa-sync",
				JSON.stringify({ publishOutbox: true, pushDesk: true }),
				"```",
			].join("\n");
			emitCodex(
				codexLines(
					["self-sync-desk.txt", `outbox/${e2e.collabSelfSyncNoteName}`],
					reply,
				),
			);
			return true;
		}
		writeFileSync(
			join(cwd, e2e.collabPrivateDraftName),
			e2e.collabPrivateDraftText,
		);
		writeFileSync(join(outboxDir, e2e.collabReportName), e2e.collabReportV1);
		emitCodex(
			codexLines(
				[e2e.collabPrivateDraftName, `outbox/${e2e.collabReportName}`],
				`已在工作区写好私有草稿 ${e2e.collabPrivateDraftName} 和待发布产物 outbox/${e2e.collabReportName}。`,
			),
		);
		return true;
	}

	if (requestText.includes(e2e.collabReviewTrigger)) {
		const inboxReport = join(cwd, "inbox", e2e.collabReportName);
		const leakedRoot = join(cwd, e2e.collabPrivateDraftName);
		const leakedInbox = join(cwd, "inbox", e2e.collabPrivateDraftName);
		if (!existsSync(inboxReport)) {
			emitCodex(
				[
					{
						type: "turn.failed",
						message: `Missing inbox/${e2e.collabReportName} on Machine 2.`,
					},
				],
				1,
			);
			return true;
		}
		if (existsSync(leakedRoot) || existsSync(leakedInbox)) {
			emitCodex(
				[
					{
						type: "turn.failed",
						message: `Private draft ${e2e.collabPrivateDraftName} leaked to Machine 2.`,
					},
				],
				1,
			);
			return true;
		}
		const v1 = readFileSync(inboxReport, "utf8");
		const outboxDir = join(cwd, "outbox");
		mkdirSync(outboxDir, { recursive: true });
		writeFileSync(
			join(outboxDir, e2e.collabReportName),
			`${v1}${e2e.collabReportV2Suffix}`,
		);
		emitCodex(
			codexLines(
				[`outbox/${e2e.collabReportName}`],
				`已读取 inbox/${e2e.collabReportName}，确认未见私有草稿，已写入修订稿 outbox/${e2e.collabReportName}。`,
			),
		);
		return true;
	}

	if (requestText.includes(e2e.collabMountTrigger)) {
		const briefPath = join(cwd, e2e.collabMountBriefName);
		if (!existsSync(briefPath)) {
			emitCodex(
				[
					{
						type: "turn.failed",
						message: `Missing ${e2e.collabMountBriefName} in mounted directory.`,
					},
				],
				1,
			);
			return true;
		}
		const brief = readFileSync(briefPath, "utf8").trim();
		writeFileSync(
			join(cwd, e2e.collabMountOutputName),
			`Mounted output: ${brief}\n`,
		);
		emitCodex(
			codexLines(
				[e2e.collabMountOutputName],
				`已读取 ${briefPath}（${brief}）并在挂载目录写入 ${e2e.collabMountOutputName}。`,
				`cat ${briefPath}`,
			),
		);
		return true;
	}

	return false;
};

// Commits on a new branch of the clone in work/site, then asks the owner of
// this computer to push it, through the tool server Codex gets on its command
// line.
async function runOwnerPush(
	cwd: string,
	argv: readonly string[],
	branch: string,
) {
	const site = join(cwd, "work", "site");
	function git(...args: string[]) {
		execFileSync("git", ["-C", site, ...args], { stdio: "pipe" });
	}
	if (!existsSync(site)) {
		const remote = process.env.E2E_REMOTE ?? "";
		execFileSync("git", ["clone", "--quiet", remote, site], { stdio: "pipe" });
	}
	try {
		git("rev-parse", "--verify", branch);
	} catch {
		git("switch", "--quiet", "-c", branch, "origin/main");
		git("commit", "--quiet", "--allow-empty", "-m", branch);
	}
	const setting = `mcp_servers.${ownerToolServer}.url=`;
	const url = argv.find((arg) => arg.startsWith(setting));
	if (url === undefined) throw new Error("Codex got no owner tool.");
	const response = await fetch(JSON.parse(url.slice(setting.length)), {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${process.env.PUPA_OWNER_TOOL_TOKEN}`,
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: ownerToolName,
				arguments: {
					command: `git push -u origin ${branch}`,
					reason: e2e.ownerPushReason,
					cwd: "work/site",
				},
			},
		}),
	});
	const last = (await response.text())
		.split("\n")
		.findLast((line) => line.startsWith("data: "));
	const { result } = JSON.parse(last?.slice("data: ".length) ?? "{}");
	emitCodex(codexLines([], `${branch}: ${result.content[0].text}`));
}

const runFakeAcp = (cwd: string) => {
	const write = (msg: Record<string, unknown>) =>
		process.stdout.write(`${JSON.stringify(msg)}\n`);
	let buffer = "";
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk: string) => {
		buffer += chunk;
		for (
			let end = buffer.indexOf("\n");
			end !== -1;
			end = buffer.indexOf("\n")
		) {
			const line = buffer.slice(0, end).trim();
			buffer = buffer.slice(end + 1);
			if (line === "") continue;
			const msg = JSON.parse(line) as { id?: number; method?: string };
			if (msg.method === "initialize") {
				write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
			} else if (msg.method === "session/new") {
				write({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						sessionId: "e2e-acp-session",
						configOptions: [
							{
								id: "thought_level",
								options: ["low", "medium", "high", "xhigh"],
							},
						],
					},
				});
			} else if (msg.method === "session/set_config_option") {
				write({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						configOptions: [
							{
								id: "thought_level",
								options: ["low", "medium", "high", "xhigh"],
							},
						],
					},
				});
			} else if (msg.method === "session/prompt") {
				writeFileSync(join(cwd, "agy-acp-invoked.txt"), "acp\n");
				write({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						update: {
							sessionUpdate: "agent_message_chunk",
							content: { type: "text", text: e2e.machineReply },
						},
					},
				});
				write({
					jsonrpc: "2.0",
					id: msg.id,
					result: { stopReason: "end_turn" },
				});
			}
		}
	});
};

if (import.meta.main) {
	const [name = "", ...argv] = process.argv.slice(2);
	const answers: readonly Answer[] =
		Object.entries(fakePrograms).find(([program]) => program === name)?.[1] ??
		[];
	if (name === "agy" && argv[0] === "acp") {
		runFakeAcp(process.cwd());
	} else {
		if (name === "agy" && argv.includes("--output-format")) {
			writeFileSync(
				join(process.cwd(), "agy-invoked.txt"),
				`${argv.join(" ")}\n`,
			);
		}
		if (name === "codex" && containsRun(argv, ["exec", "--json"])) {
			const stdin = readFileSync(0, "utf8");
			const branch = new RegExp(`${e2e.ownerPushTrigger} (\\S+)`).exec(
				stdin.split("Request to act on:").at(-1) ?? "",
			)?.[1];
			if (branch !== undefined) {
				await runOwnerPush(process.cwd(), argv, branch);
				process.exit(process.exitCode ?? 0);
			}
			if (runDynamicCodex(process.cwd(), stdin)) {
				process.exit(process.exitCode ?? 0);
			}
		}
		const answer = answers.find((candidate) =>
			containsRun(argv, candidate.argv),
		);
		if (answer === undefined) {
			process.stderr.write(
				`fake ${name}: unexpected arguments ${argv.join(" ")}\n`,
			);
			process.exitCode = 2;
		} else {
			if (answer.writes !== undefined) {
				writeFileSync(
					join(process.cwd(), answer.writes.name),
					answer.writes.text,
				);
			}
			process.stdout.write(answer.stdout.map((line) => `${line}\n`).join(""));
			if (answer.stderr !== undefined) {
				process.stderr.write(answer.stderr.map((line) => `${line}\n`).join(""));
			}
			process.exitCode = answer.code ?? 0;
		}
	}
}
