import {
	cpSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { RunStep } from "../../../packages/contract/src/events.ts";
import {
	imageSentences,
	modalityOf,
} from "../../../packages/contract/src/images.ts";
import {
	type ClaudePermissions,
	claudePermissionsOf,
} from "../../../packages/contract/src/permissions.ts";
import {
	type OwnerTool,
	ownerToolName,
	ownerToolServer,
	ownerToolTimeoutMs,
} from "../owner-tool.ts";
import {
	type AgentRunner,
	assertRunnerAttachments,
	type RunImage,
	type RunRequest,
} from "../runner.ts";
import { RunnerFailedError } from "../runner-failure.ts";
import { claudeVersionSupported } from "./claude-version.ts";
import {
	type CliRunnerOptions,
	type CommandResult,
	type CommandRun,
	confineHookCommand,
	finishCli,
	isMissingCommand,
	launchOutsideWorkspace,
	refreshHookInterpreter,
	runCommand,
	selectHookExecutable,
	withoutNodeStartup,
} from "./command.ts";
import {
	agentEnvironment,
	agentTools,
	blockedLaunchRoots,
	confineRuntimeDir,
	type Isolation,
	prepareScratchDir,
	sandboxFor,
} from "./confine.ts";
import { projectNotes } from "./project-notes.ts";

const summaryKeys = [
	"description",
	"command",
	"file_path",
	"notebook_path",
	"pattern",
	"url",
	"query",
	"path",
	"prompt",
	"skill",
] as const;
const summaryLength = 160;
const confineHookSource = fileURLToPath(
	new URL("./confine-hook.ts", import.meta.url),
);
const confineSource = fileURLToPath(new URL("./confine.ts", import.meta.url));
const loopbackSource = fileURLToPath(
	new URL("../loopback.ts", import.meta.url),
);
const permissionsSource = fileURLToPath(
	new URL("../../../packages/contract/src/permissions.ts", import.meta.url),
);

// The copy lives under the home directory, not the temporary directory, so a
// workspace set to TMPDIR does not contain it. The next Claude launch recopies
// these files from Pupa's install. That does not protect a concurrent run that
// already copied the runtime, a poisoned install source, or the interpreter
// and claude on PATH.
const confineHookScript = () => {
	const hookDir = confineRuntimeDir();
	mkdirSync(join(hookDir, "node_modules"), { recursive: true });
	const script = join(hookDir, "confine-hook.ts");
	cpSync(confineHookSource, script);
	cpSync(loopbackSource, join(hookDir, "loopback.ts"));
	cpSync(permissionsSource, join(hookDir, "permissions.ts"));
	writeFileSync(
		join(hookDir, "confine.ts"),
		readFileSync(confineSource, "utf8")
			.replaceAll(
				'from "../../../packages/contract/src/permissions.ts"',
				'from "./permissions.ts"',
			)
			.replaceAll('from "../loopback.ts"', 'from "./loopback.ts"'),
	);
	const zodPackage = dirname(
		createRequire(import.meta.url).resolve("zod/package.json"),
	);
	cpSync(zodPackage, join(hookDir, "node_modules", "zod"), {
		recursive: true,
		dereference: true,
	});
	return script;
};

const Typed = z.object({ type: z.string() });
const AssistantMessage = z.object({
	message: z.object({ content: z.array(z.unknown()) }),
});
const UserMessage = z.object({
	message: z.object({ content: z.union([z.string(), z.array(z.unknown())]) }),
});
const ResultMessage = z.object({
	subtype: z.string(),
	is_error: z.boolean(),
	result: z.string().optional(),
	errors: z.array(z.string()).optional(),
	startup_failure_reason: z.string().optional(),
});
const TextBlock = z.object({ text: z.string() });
const ToolUseBlock = z.object({
	id: z.string(),
	name: z.string(),
	input: z.record(z.string(), z.unknown()),
});
const ToolResultBlock = z.object({
	tool_use_id: z.string(),
	is_error: z.boolean().optional(),
});

export type SdkEvent =
	| { kind: "steps"; steps: RunStep[] }
	| { kind: "reply"; text: string };

const typeOf = (value: unknown) => Typed.safeParse(value).data?.type;

const clip = (text: string) => {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= summaryLength
		? flat
		: `${flat.slice(0, summaryLength - 1)}…`;
};

const summarize = (input: Record<string, unknown>) => {
	for (const key of summaryKeys) {
		const value = input[key];
		if (typeof value === "string" && value.trim() !== "") return clip(value);
	}
	return "";
};

const assistantSteps = (block: unknown): RunStep[] => {
	switch (typeOf(block)) {
		case "text": {
			const { text } = TextBlock.parse(block);
			return text.trim() === "" ? [] : [{ kind: "note", text }];
		}
		case "tool_use": {
			const { id, name, input } = ToolUseBlock.parse(block);
			return [
				{ kind: "tool", callId: id, tool: name, summary: summarize(input) },
			];
		}
		default:
			return [];
	}
};

const userSteps = (block: unknown): RunStep[] => {
	if (typeOf(block) !== "tool_result") return [];
	const { tool_use_id, is_error } = ToolResultBlock.parse(block);
	return [{ kind: "tool-result", callId: tool_use_id, ok: is_error !== true }];
};

export const mapSdkMessage = (message: unknown): SdkEvent => {
	switch (typeOf(message)) {
		case "assistant": {
			const { content } = AssistantMessage.parse(message).message;
			return { kind: "steps", steps: content.flatMap(assistantSteps) };
		}
		case "user": {
			const { content } = UserMessage.parse(message).message;
			return {
				kind: "steps",
				steps: typeof content === "string" ? [] : content.flatMap(userSteps),
			};
		}
		case "result": {
			const result = ResultMessage.parse(message);
			if (result.subtype === "success" && !result.is_error) {
				return { kind: "reply", text: result.result ?? "" };
			}
			const detail = result.errors?.join("; ") || result.result || "no detail";
			if (result.startup_failure_reason === "sandbox_required_unavailable") {
				throw new RunnerFailedError({
					reason: "sandbox-unavailable",
					detail: `The sandbox that confines the agent could not start, so the agent did not run: ${detail}`,
				});
			}
			throw new Error(
				`Claude Code ended with result ${result.subtype}${result.is_error ? " (is_error)" : ""}: ${detail}`,
			);
		}
		default:
			return { kind: "steps", steps: [] };
	}
};

// How Claude Code names the tool in its messages and permission rules.
const ownerToolId = `mcp__${ownerToolServer}__${ownerToolName}`;

// The per-server `timeout` overrides MCP_TOOL_TIMEOUT and also lifts the limit
// of five minutes without a word from the server, which that variable does not.
function ownerToolConfig({ url }: OwnerTool) {
	return {
		mcpServers: {
			[ownerToolServer]: { type: "http", url, timeout: ownerToolTimeoutMs },
		},
	};
}

// The machine program reports this tool's steps itself.
function withoutOwnerToolSteps(
	emit: (step: RunStep) => void,
): (step: RunStep) => void {
	const calls = new Set<string>();
	return (step) => {
		if (step.kind === "tool" && step.tool === ownerToolId) {
			calls.add(step.callId);
			return;
		}
		if (step.kind === "tool-result" && calls.has(step.callId)) return;
		emit(step);
	};
}

type ClaudeRunnerOptions = CliRunnerOptions & {
	env?: NodeJS.ProcessEnv;
};

const childEnvironment = (
	source: NodeJS.ProcessEnv,
	scratchDir: string,
): NodeJS.ProcessEnv => {
	const child: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(
		agentEnvironment(source, scratchDir),
	)) {
		if (typeof value === "string") child[name] = value;
	}
	return child;
};

const sessionSettings = (
	sandbox: ReturnType<typeof sandboxFor>,
	workspace: string,
	scratchDir: string,
	privateDir: string | undefined,
	env: NodeJS.ProcessEnv,
	allowOutside: boolean,
	ultracode: boolean,
) => {
	const interpreter = selectHookExecutable({
		execPath: process.execPath,
		workspace,
		scratchDir,
		env,
		runtimeDir: confineRuntimeDir(),
		electron: process.versions.electron !== undefined,
	});
	if (interpreter.copyFrom !== undefined) {
		refreshHookInterpreter(interpreter.copyFrom, interpreter.executable);
	}
	return {
		disableClaudeAiConnectors: true,
		...(ultracode ? { ultracode: true } : {}),
		sandbox: {
			...sandbox,
			filesystem: {
				...sandbox.filesystem,
				denyRead: [
					...sandbox.filesystem.denyRead,
					...(privateDir === undefined ? [] : [privateDir]),
					confineRuntimeDir(),
				],
				denyWrite: [confineRuntimeDir()],
			},
		},
		hooks: {
			PreToolUse: [
				{
					hooks: [
						{
							type: "command",
							...confineHookCommand({
								executable: interpreter.executable,
								script: confineHookScript(),
								workspace,
								electron: interpreter.electron,
								env,
								blocked: blockedLaunchRoots(workspace, scratchDir),
								allowOutside,
							}),
							onFailure: "block",
						},
					],
				},
			],
		},
	};
};

const claudeContentBlock = (item: RunImage) => {
	const modality = modalityOf(item.mediaType);
	switch (modality) {
		case "image":
			return {
				type: "image",
				source: {
					type: "base64",
					media_type: item.mediaType,
					data: readFileSync(item.path).toString("base64"),
				},
			};
		case "pdf":
			return {
				type: "document",
				title: item.name,
				source: {
					type: "base64",
					media_type: "application/pdf",
					data: readFileSync(item.path).toString("base64"),
				},
			};
		case "text":
			return {
				type: "document",
				title: item.name,
				source: {
					type: "text",
					media_type: "text/plain",
					data: readFileSync(item.path, "utf8"),
				},
			};
		case "audio":
		case "video":
			throw new RunnerFailedError({
				reason: "agent",
				detail: imageSentences.modality("Claude Code", modality),
			});
		default: {
			const _exhaustive: never = modality;
			return _exhaustive;
		}
	}
};

const claudeUserLine = (prompt: string, images: readonly RunImage[]) =>
	`${JSON.stringify({
		type: "user",
		message: {
			role: "user",
			content: [
				{ type: "text", text: prompt },
				...images.map(claudeContentBlock),
			],
		},
	})}\n`;

const claudeArgs = (
	model: string,
	settings: string,
	appendFile: string | undefined,
	permissions: ClaudePermissions,
	withImages: boolean,
	effort: string | undefined,
	mcpConfigFile: string | undefined,
): string[] => [
	"--print",
	"--output-format",
	"stream-json",
	"--verbose",
	...(withImages ? ["--input-format", "stream-json"] : []),
	"--permission-mode",
	permissions.permissionMode,
	// Older than 2.1.295 either rejects this flag or lets a failed
	// confinement hook through. The machine probe rejects those versions
	// before a run is dispatched.
	"--permission-prompts",
	permissions.permissionPrompts,
	"--no-session-persistence",
	"--strict-mcp-config",
	// An empty value has to sit in this one argument. A following empty
	// argument is read as the next flag.
	"--setting-sources=",
	"--tools",
	agentTools.join(","),
	"--model",
	model,
	...(effort === undefined ? [] : ["--effort", effort]),
	"--settings",
	settings,
	...(appendFile === undefined
		? []
		: ["--append-system-prompt-file", appendFile]),
	...(mcpConfigFile === undefined
		? []
		: ["--mcp-config", mcpConfigFile, "--allowedTools", ownerToolId]),
];

const resolveWorkspaceScratch = (
	workspace: string,
	rawRoot: string,
	rawScratch: string,
): string => {
	const withinRoot =
		rawScratch === rawRoot ||
		rawScratch.startsWith(rawRoot.endsWith(sep) ? rawRoot : `${rawRoot}${sep}`);
	if (!withinRoot) {
		prepareScratchDir(rawScratch);
		return realpathSync.native(rawScratch);
	}
	const rel = relative(rawRoot, rawScratch);
	const segments = rel === "" ? [] : rel.split(sep);
	let current = workspace;
	for (const segment of segments) {
		current = join(current, segment);
		try {
			if (lstatSync(current).isSymbolicLink()) {
				throw new Error(`Scratch directory cannot be a symlink: ${current}`);
			}
		} catch (error) {
			if (
				!(error instanceof Error && "code" in error && error.code === "ENOENT")
			) {
				throw error;
			}
		}
	}
	prepareScratchDir(current);
	const realScratch = realpathSync.native(current);
	if (
		realScratch !== workspace &&
		!realScratch.startsWith(
			workspace.endsWith(sep) ? workspace : `${workspace}${sep}`,
		)
	) {
		throw new Error("Scratch directory escaped the workspace root.");
	}
	return realScratch;
};

const prepareLaunch = (
	request: RunRequest,
	isolation: Isolation,
	env: NodeJS.ProcessEnv,
) => {
	const rawRoot = resolve(request.workspace.rootPath);
	const workspace = realpathSync.native(rawRoot);
	const scratchDir = resolveWorkspaceScratch(
		workspace,
		rawRoot,
		resolve(request.workspace.scratchDir),
	);
	const append = [request.systemPrompt, projectNotes(workspace)]
		.filter((part) => part !== undefined && part !== "")
		.join("\n\n");
	let privateDir: string | undefined;
	let appendFile: string | undefined;
	const cleanup = () => {
		if (privateDir !== undefined) {
			rmSync(privateDir, { recursive: true, force: true });
		}
	};
	try {
		// Windows launches a .cmd shim through cmd.exe, whose command line
		// stops at 8,191 characters. The settings JSON lives in this file.
		privateDir = mkdtempSync(join(tmpdir(), "pupa-claude-"));
		if (append !== "") {
			appendFile = join(privateDir, "append.txt");
			writeFileSync(appendFile, append, { mode: 0o600 });
		}
		const home = realpathSync.native(homedir());
		const permissions = claudePermissionsOf(request.permissions);
		const thinking =
			request.thinking?.runner === "claude-code" ? request.thinking : undefined;
		const bypass = permissions.permissionMode === "bypassPermissions";
		const sandbox = sandboxFor({
			rootPath: workspace,
			scratchDir,
			home,
			isolation,
			env: agentEnvironment(env, scratchDir),
			agentAllowRead: permissions.allowRead,
			agentAllowDomains: permissions.allowDomains,
			agentAllowEnv: permissions.allowEnv,
			protectedRead: [privateDir],
			enabled: !bypass,
		});
		const settingsFile = join(privateDir, "settings.json");
		writeFileSync(
			settingsFile,
			JSON.stringify(
				sessionSettings(
					sandbox,
					workspace,
					scratchDir,
					privateDir,
					env,
					bypass,
					thinking?.ultracode === true,
				),
			),
			{ mode: 0o600 },
		);
		let mcpConfigFile: string | undefined;
		if (request.ownerTool !== undefined) {
			// A command line is readable by every program on the computer, and the
			// address carries a token.
			mcpConfigFile = join(privateDir, "mcp.json");
			writeFileSync(
				mcpConfigFile,
				JSON.stringify(ownerToolConfig(request.ownerTool)),
				{ mode: 0o600 },
			);
		}
		const images = request.images ?? [];
		return {
			args: claudeArgs(
				request.model,
				settingsFile,
				appendFile,
				permissions,
				images.length > 0,
				thinking?.effort ?? undefined,
				mcpConfigFile,
			),
			cwd: workspace,
			scratchDir,
			input:
				images.length === 0
					? request.prompt
					: claudeUserLine(request.prompt, images),
			env: childEnvironment(env, scratchDir),
			cleanup,
		};
	} catch (error) {
		cleanup();
		throw error;
	}
};

const streamCommand = async function* (
	run: CommandRun,
	launch: {
		command: string;
		args: readonly string[];
		cwd: string;
		input: string;
		env: NodeJS.ProcessEnv;
		signal: AbortSignal;
		blocked?: readonly string[];
		childrenDir?: string;
	},
	abort: AbortController,
): AsyncGenerator<unknown, CommandResult> {
	const lines: string[] = [];
	let wake: (() => void) | undefined;
	let settled = false;
	let outcome: CommandResult | undefined;
	let failure: unknown;
	const notify = () => {
		const current = wake;
		wake = undefined;
		current?.();
	};
	const runPromise = run({
		...launch,
		onLine: (line) => {
			lines.push(line);
			notify();
		},
	}).then(
		(result) => {
			outcome = result;
		},
		(error: unknown) => {
			failure = error;
		},
	);
	void runPromise.finally(() => {
		settled = true;
		notify();
	});
	try {
		while (lines.length > 0 || !settled) {
			if (lines.length === 0) {
				await new Promise<void>((resolve) => {
					if (lines.length > 0 || settled) {
						resolve();
						return;
					}
					wake = resolve;
				});
				continue;
			}
			const line = lines.shift();
			if (line === undefined) continue;
			let message: unknown;
			try {
				message = JSON.parse(line);
			} catch {
				continue;
			}
			yield message;
		}
		if (failure !== undefined) throw failure;
		if (outcome === undefined) {
			throw new Error("Claude Code exited without sending a result.");
		}
		return outcome;
	} finally {
		if (!settled) abort.abort();
		await runPromise.catch(() => undefined);
	}
};

export async function* openAgentSession({
	request,
	isolation,
	abortController,
	command = "claude",
	run = runCommand,
	env = process.env,
	pathBase,
	childrenDir,
}: {
	request: RunRequest;
	isolation: Isolation;
	abortController: AbortController;
	command?: string;
	run?: CommandRun;
	env?: NodeJS.ProcessEnv;
	pathBase?: string;
	childrenDir?: string;
}): AsyncGenerator<unknown, CommandResult> {
	let cleanup = () => {};
	try {
		const launch = prepareLaunch(request, isolation, env);
		cleanup = launch.cleanup;
		const resolved =
			run === runCommand
				? launchOutsideWorkspace(
						command,
						launch.cwd,
						launch.env,
						"Claude Code",
						pathBase,
						launch.scratchDir,
					)
				: undefined;
		const executable = resolved?.command ?? command;
		const blocked =
			resolved?.blocked ?? blockedLaunchRoots(launch.cwd, launch.scratchDir);
		const childEnv =
			resolved === undefined ? launch.env : withoutNodeStartup(resolved.env);
		if (run === runCommand) {
			let versionText = "";
			const version = await runCommand({
				command: executable,
				args: ["--version"],
				cwd: launch.cwd,
				input: "",
				env: childEnv,
				blocked,
				signal: abortController.signal,
				childrenDir,
				onLine: (line) => {
					versionText += `${line}\n`;
				},
			});
			if (!claudeVersionSupported(`${versionText}\n${version.stderr}`)) {
				throw new RunnerFailedError({
					reason: "agent",
					detail:
						"Claude Code 版本太旧。请升级到 2.1.295 或更高，然后再 @ 它一次。",
				});
			}
		}
		return yield* streamCommand(
			run,
			{
				command: executable,
				args: launch.args,
				cwd: launch.cwd,
				input: launch.input,
				env: childEnv,
				blocked,
				signal: abortController.signal,
				childrenDir,
			},
			abortController,
		);
	} finally {
		cleanup();
	}
}

export const createClaudeCodeRunner =
	(
		isolation: Isolation,
		{
			command = "claude",
			run = runCommand,
			env = process.env,
			pathBase,
			childrenDir,
		}: ClaudeRunnerOptions = {},
	): AgentRunner =>
	async (request, emit) => {
		assertRunnerAttachments(
			"claude-code",
			request.model,
			"Claude Code",
			request.images,
		);
		const abortController = new AbortController();
		const abort = () => abortController.abort(request.signal.reason);
		request.signal.throwIfAborted();
		request.signal.addEventListener("abort", abort, { once: true });
		const session = openAgentSession({
			request,
			isolation,
			abortController,
			command,
			run,
			env,
			pathBase,
			childrenDir,
		});
		const emitStep = withoutOwnerToolSteps(emit);
		try {
			let reply: string | undefined;
			for (;;) {
				const next = await session.next();
				if (next.done) {
					if (request.signal.aborted) {
						throw request.signal.reason ?? new Error("aborted");
					}
					return finishCli(
						"Claude Code",
						reply === undefined
							? { error: "Claude Code exited without sending a result." }
							: { reply },
						next.value,
					);
				}
				const event = mapSdkMessage(next.value);
				if (event.kind === "reply") reply = event.text;
				else for (const step of event.steps) emitStep(step);
			}
		} catch (error) {
			if (isMissingCommand(error)) {
				throw new RunnerFailedError({
					reason: "agent",
					detail: `这台电脑上找不到 Claude Code（命令 ${command}），所以 Agent 没有运行。请先安装并登录，然后再 @ 它一次。`,
				});
			}
			throw error;
		} finally {
			// A throw while reading a yielded message leaves the generator
			// suspended. Closing it removes the prompt file and stops a
			// command that is still running.
			try {
				await session.return({ code: null, stderr: "" });
			} finally {
				request.signal.removeEventListener("abort", abort);
			}
		}
	};
