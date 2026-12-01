import { writeFileSync } from "node:fs";
import { join } from "node:path";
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
			argv: ["exec", "--json"],
			stdout: codexRun.map((line) => JSON.stringify(line)),
			writes: e2e.machineFile,
		},
	],
	agent: [
		{ argv: ["--version"], stdout: ["2026.01.20-e2e"] },
		process.env.PUPA_E2E_CURSOR_LOGGED_IN === "1"
			? { argv: ["status"], stdout: [JSON.stringify({ loggedIn: true })] }
			: {
					argv: ["status"],
					stdout: ["Not logged in. Run agent login"],
					code: 1,
				},
	],
	agy: [
		{ argv: ["--version"], stdout: ["1.5.20"] },
		process.env.PUPA_E2E_AGY_READY === "1"
			? {
					argv: ["models"],
					stdout: ["gemini-4-hydrogen\tGemini 4 Hydrogen"],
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

if (import.meta.main) {
	const [name = "", ...argv] = process.argv.slice(2);
	const answers: readonly Answer[] =
		Object.entries(fakePrograms).find(([program]) => program === name)?.[1] ??
		[];
	if (name === "agy" && argv.includes("--output-format")) {
		writeFileSync(
			join(process.cwd(), "agy-invoked.txt"),
			`${argv.join(" ")}\n`,
		);
	}
	const answer = answers.find((candidate) => containsRun(argv, candidate.argv));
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
