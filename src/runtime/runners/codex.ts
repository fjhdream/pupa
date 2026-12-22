import { z } from "zod";
import type { RunStep } from "../../../packages/contract/src/events.ts";
import { codexPermissionsOf } from "../../../packages/contract/src/permissions.ts";
import {
	type OwnerTool,
	ownerToolName,
	ownerToolServer,
	ownerToolTimeoutMs,
} from "../owner-tool.ts";
import {
	type AgentRunner,
	assertRunnerAttachments,
	type RunRequest,
} from "../runner.ts";
import { RunnerFailedError } from "../runner-failure.ts";
import {
	type CliRunnerOptions,
	type CommandResult,
	clipSummary,
	finishCli,
	isMissingCommand,
	launchOutsideWorkspace,
	runCommand,
	taskText,
} from "./command.ts";

const CodexItem = z.object({
	id: z.string().optional(),
	type: z.string(),
	text: z.string().optional(),
	command: z.string().optional(),
	status: z.string().optional(),
	exit_code: z.number().nullable().optional(),
	server: z.string().optional(),
	tool: z.string().optional(),
	query: z.string().optional(),
	error: z.unknown().optional(),
	changes: z
		.array(
			z.object({
				path: z.string().optional(),
				kind: z.string().optional(),
			}),
		)
		.optional(),
});

const CodexLine = z.object({
	type: z.string(),
	message: z.string().optional(),
	error: z.unknown().optional(),
	item: CodexItem.optional(),
});

type CodexItemShape = z.infer<typeof CodexItem>;

const textOf = (error: unknown): string | undefined => {
	if (typeof error === "string" && error.trim() !== "") return error.trim();
	if (
		typeof error === "object" &&
		error !== null &&
		"message" in error &&
		typeof error.message === "string" &&
		error.message.trim() !== ""
	) {
		return error.message.trim();
	}
	return undefined;
};

const commandOk = (item: CodexItemShape) =>
	typeof item.exit_code === "number"
		? item.exit_code === 0
		: item.status !== "failed";

const toolOf = (
	item: CodexItemShape,
): { tool: string; summary: string; ok: boolean } | undefined => {
	switch (item.type) {
		case "command_execution":
			return {
				tool: "command",
				summary: clipSummary(item.command ?? ""),
				ok: commandOk(item),
			};
		case "file_change":
			return {
				tool: "file_change",
				summary: clipSummary(
					(item.changes ?? [])
						.flatMap((change) =>
							change.path === undefined ? [] : [change.path],
						)
						.join(", "),
				),
				ok: item.status !== "failed",
			};
		case "mcp_tool_call":
			return {
				tool: item.tool ?? "mcp",
				summary: clipSummary(
					item.server === undefined
						? (item.tool ?? "")
						: `${item.server}/${item.tool ?? "mcp"}`,
				),
				ok: item.error == null && item.status !== "failed",
			};
		case "web_search":
			return {
				tool: "web_search",
				summary: clipSummary(item.query ?? ""),
				ok: item.status !== "failed",
			};
		default:
			return undefined;
	}
};

export const createCodexTranscript = () => {
	let reply = "";
	let failure: string | undefined;
	let sequence = 0;
	const opened = new Set<string>();
	const push = (line: string): RunStep[] => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return [];
		}
		const event = CodexLine.safeParse(parsed);
		if (!event.success) return [];
		if (event.data.type === "error" || event.data.type === "turn.failed") {
			failure =
				textOf(event.data.message) ??
				textOf(event.data.error) ??
				"Codex 这次运行失败了。";
			return [];
		}
		// An `error` also reports a dropped connection Codex then restores.
		if (event.data.type === "turn.completed") {
			failure = undefined;
			return [];
		}
		if (
			event.data.type !== "item.started" &&
			event.data.type !== "item.completed"
		) {
			return [];
		}
		const item = event.data.item;
		if (item === undefined) return [];
		if (item.type === "agent_message") {
			const text = item.text?.trim() ?? "";
			if (text === "") return [];
			reply = text;
			return [{ kind: "note", text }];
		}
		// The machine program shows this call itself, with the owner's answer.
		if (item.server === ownerToolServer && item.tool === ownerToolName) {
			return [];
		}
		const described = toolOf(item);
		if (described === undefined) return [];
		sequence += 1;
		const callId = item.id ?? `codex-${sequence}`;
		if (event.data.type === "item.started") {
			opened.add(callId);
			return [
				{
					kind: "tool",
					callId,
					tool: described.tool,
					summary: described.summary,
				},
			];
		}
		const steps: RunStep[] = [];
		if (!opened.has(callId)) {
			steps.push({
				kind: "tool",
				callId,
				tool: described.tool,
				summary: described.summary,
			});
		}
		steps.push({ kind: "tool-result", callId, ok: described.ok });
		return steps;
	};
	return {
		push,
		finish: (): { reply?: string; error?: string } => {
			if (failure !== undefined) return { error: failure };
			if (reply.trim() === "") {
				return { error: "Codex 结束了，但没有写出回复。" };
			}
			return { reply };
		},
	};
};

// Every program on this computer can read a command line, and whoever has the
// token can ask in the agent's name.
const ownerToolTokenEnv = "PUPA_OWNER_TOOL_TOKEN";

function ownerToolEnv({ url }: OwnerTool): NodeJS.ProcessEnv {
	return { [ownerToolTokenEnv]: new URL(url).pathname.slice(1) };
}

function ownerToolConfig({ url }: OwnerTool): string[] {
	const server = `mcp_servers.${ownerToolServer}`;
	return [
		"-c",
		`${server}.url=${JSON.stringify(new URL("/", url).href)}`,
		"-c",
		`${server}.bearer_token_env_var="${ownerToolTokenEnv}"`,
		"-c",
		`${server}.tool_timeout_sec=${ownerToolTimeoutMs / 1_000}`,
		"-c",
		`${server}.default_tools_approval_mode="approve"`,
		// Leaves only the direct call. Codex would otherwise hide the tool behind a
		// lookup and run it in a script that returns before the owner has answered,
		// and the agent often ended the run there.
		"-c",
		`${server}.omit_tools_from=["code_mode","deferred"]`,
		// `codex exec` ignores --ask-for-approval. Without this line Codex tells
		// the agent to ask for approvals that exec always rejects.
		"-c",
		'approval_policy="never"',
		// The owner's ChatGPT connectors, GitHub among them, load even without the
		// user config. The agent would try those instead of asking the owner.
		"-c",
		"features.apps=false",
	];
}

export const codexArgs = (request: RunRequest): string[] => {
	const permissions = codexPermissionsOf(request.permissions);
	const thinking =
		request.thinking?.runner === "codex" ? request.thinking : undefined;
	const config = [
		...(thinking?.modelReasoningEffort === null ||
		thinking?.modelReasoningEffort === undefined
			? []
			: ["-c", `model_reasoning_effort=${thinking.modelReasoningEffort}`]),
		...(thinking?.serviceTier === null || thinking?.serviceTier === undefined
			? []
			: ["-c", `service_tier=${thinking.serviceTier}`]),
		...(request.ownerTool === undefined
			? []
			: ownerToolConfig(request.ownerTool)),
	];
	return [
		"--ask-for-approval",
		permissions.askForApproval,
		...config,
		"exec",
		"--json",
		"--color",
		"never",
		"--sandbox",
		permissions.sandbox,
		"--ignore-user-config",
		"--ignore-rules",
		"--skip-git-repo-check",
		"--ephemeral",
		"--cd",
		request.workspace.rootPath,
		"--model",
		request.model,
		...(request.images ?? []).flatMap((image) => ["--image", image.path]),
		...((request.images?.length ?? 0) > 0 ? ["--"] : []),
		"-",
	];
};

export const createCodexRunner =
	({
		command = "codex",
		run = runCommand,
		env,
		pathBase,
		childrenDir,
	}: CliRunnerOptions = {}): AgentRunner =>
	async (request, emit) => {
		assertRunnerAttachments("codex", request.model, "Codex", request.images);
		const transcript = createCodexTranscript();
		let outcome: CommandResult;
		try {
			const launch =
				run === runCommand
					? launchOutsideWorkspace(
							command,
							request.workspace.rootPath,
							env ?? process.env,
							"Codex",
							pathBase,
							request.workspace.scratchDir,
						)
					: undefined;
			outcome = await run({
				command: launch?.command ?? command,
				args: codexArgs(request),
				cwd: request.workspace.rootPath,
				input: taskText(request),
				signal: request.signal,
				env:
					request.ownerTool === undefined
						? launch?.env
						: {
								...(launch?.env ?? env ?? process.env),
								...ownerToolEnv(request.ownerTool),
							},
				blocked: launch?.blocked,
				childrenDir,
				onLine: (line) => {
					for (const step of transcript.push(line)) emit(step);
				},
			});
		} catch (error) {
			if (isMissingCommand(error)) {
				throw new RunnerFailedError({
					reason: "agent",
					detail: `这台电脑上找不到 Codex（命令 ${command}），所以 Agent 没有运行。请先安装并登录，然后再 @ 它一次。`,
				});
			}
			throw error;
		}
		if (request.signal.aborted) {
			throw request.signal.reason ?? new Error("aborted");
		}
		return finishCli("Codex", transcript.finish(), outcome);
	};
