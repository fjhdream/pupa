import { randomBytes } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import http from "node:http";
import { relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { ApiError } from "../../packages/contract/src/errors.ts";
import type { RunStep } from "../../packages/contract/src/events.ts";
import { newId, type RunId } from "../../packages/contract/src/ids.ts";
import {
	MachineCommandAnswer,
	type MachineCommandRequest,
	machineApi,
} from "../../packages/contract/src/machine-api.ts";
import {
	OwnerCommand,
	ownerCommandLimits,
} from "../../packages/contract/src/owner-commands.ts";
import { pathOf } from "../../packages/contract/src/route.ts";
import { traceIdHeader } from "../../packages/contract/src/version.ts";
import type { Logger } from "../runtime/log.ts";
import { isLoopbackHostname } from "../runtime/loopback.ts";
import {
	type OwnerTool,
	ownerToolName,
	ownerToolServer,
} from "../runtime/owner-tool.ts";
import { clipSummary, within } from "../runtime/runners/command.ts";
import { blockedLaunchRoots } from "../runtime/runners/confine.ts";
import { workspaceScrubber } from "../runtime/runners/scrub.ts";
import type { ExecutionWorkspace } from "../runtime/workspace.ts";
import { ownerEnvironment, runOwnerCommand } from "./owner-shell.ts";
import type { MachineTransport } from "./transport.ts";

const maxBodyBytes = 1024 * 1024;

const RpcMessage = z.object({
	id: z.union([z.string(), z.number()]).nullish(),
	method: z.string(),
	params: z.record(z.string(), z.unknown()).optional(),
});
type RpcMessage = z.infer<typeof RpcMessage>;

const ToolCall = z.object({
	name: z.literal(ownerToolName),
	arguments: z.record(z.string(), z.unknown()).default({}),
	_meta: z
		.object({ progressToken: z.union([z.string(), z.number()]).optional() })
		.optional(),
});

const tool = {
	name: ownerToolName,
	description:
		"Ask the owner of this computer to run one shell command outside the sandbox, with the owner's files, network and logins. Waits for the answer, runs the command once if the owner allows it, and returns its exit code and output.",
	inputSchema: {
		type: "object",
		properties: {
			command: {
				type: "string",
				description:
					"One plain command, exactly as it should run. The owner reads this text.",
			},
			reason: {
				type: "string",
				description:
					"One sentence for the owner: why this command is needed, in the language of the request.",
			},
			cwd: {
				type: "string",
				description:
					"Directory to run in, relative to the workspace. Leave it out to run in the workspace itself.",
			},
		},
		required: ["command", "reason"],
	},
};

const inputHelp = `Send \`command\` (at most ${ownerCommandLimits.command} characters), \`reason\` (one sentence, at most ${ownerCommandLimits.reason} characters) and, only when the command has to run in a subdirectory, \`cwd\` (an existing directory inside the workspace, relative to it). Correct the input and call the tool again.`;

const goOn =
	"Do not look for another way to do the same thing. Finish what you can, and name the missing command in your reply.";

interface ToolReply {
	text: string;
	failed: boolean;
}

export interface OwnerCommandRun {
	runId: RunId;
	epoch: number | undefined;
	workspace: Pick<
		ExecutionWorkspace,
		"rootPath" | "scratchDir" | "redactRoots"
	>;
	signal: AbortSignal;
	emit: (step: RunStep) => void;
}

interface OpenRun extends OwnerCommandRun {
	requests: Map<string, Promise<ToolReply>>;
	asked: number;
}

interface AskedCommand {
	command: OwnerCommand;
	directory: string;
}

export interface OwnerCommands {
	// Undefined when the tool could not start. The run then goes on without it.
	open(
		run: OwnerCommandRun,
	): Promise<(OwnerTool & { close(): Promise<void> }) | undefined>;
	close(): void;
}

function directoryInside(rootPath: string, cwd: string): string | undefined {
	try {
		const directory = realpathSync.native(resolve(rootPath, cwd));
		return within(realpathSync.native(rootPath), directory) &&
			statSync(directory).isDirectory()
			? directory
			: undefined;
	} catch {
		return undefined;
	}
}

function readInput(
	rootPath: string,
	input: Record<string, unknown>,
): { ok: true; asked: AskedCommand } | { ok: false; problem: string } {
	const parsed = OwnerCommand.safeParse({ ...input, id: newId.ownerCommand() });
	if (!parsed.success) {
		return {
			ok: false,
			problem: parsed.error.issues
				.map((issue) => `${issue.path.join(".")}: ${issue.message}.`)
				.join(" "),
		};
	}
	const { cwd = ".", ...command } = parsed.data;
	const directory = directoryInside(rootPath, cwd);
	if (directory === undefined) {
		return {
			ok: false,
			problem: "cwd: not an existing directory inside the workspace.",
		};
	}
	// The owner reads the directory a link leads to, not the link's name.
	const shown = relative(realpathSync.native(rootPath), directory);
	return {
		ok: true,
		asked: {
			command: shown === "" ? command : { ...command, cwd: shown },
			directory,
		},
	};
}

function scrubberOf({ workspace }: OwnerCommandRun) {
	return workspaceScrubber([workspace.rootPath, ...workspace.redactRoots]);
}

async function environmentOf(
	{ workspace: { rootPath, scratchDir } }: OwnerCommandRun,
	directory: string,
) {
	const blocked = blockedLaunchRoots(rootPath, scratchDir);
	return { env: await ownerEnvironment(rootPath, directory, blocked), blocked };
}

function problemOf({ signal }: OwnerCommandRun, error: unknown): string {
	if (signal.aborted) return "The run ended.";
	return error instanceof Error ? error.message : String(error);
}

function fromLoopback(host: string | undefined): boolean {
	try {
		return isLoopbackHostname(new URL(`http://${host}`).hostname);
	} catch {
		return false;
	}
}

async function readBody(
	request: http.IncomingMessage,
): Promise<string | undefined> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		size += chunk.length;
		if (size > maxBodyBytes) return undefined;
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString("utf8");
}

function parseMessage(body: string): RpcMessage | undefined {
	try {
		return RpcMessage.safeParse(JSON.parse(body)).data;
	} catch {
		return undefined;
	}
}

export function createOwnerCommands({
	serverUrl,
	headers,
	transport,
	log,
	childrenDir,
	pollMs = 2_000,
	beatMs = 15_000,
	limitMs = 15 * 60_000,
}: {
	serverUrl: string;
	headers: Record<string, string>;
	transport: MachineTransport;
	log: Logger;
	childrenDir?: string;
	pollMs?: number;
	beatMs?: number;
	limitMs?: number;
}): OwnerCommands {
	const runs = new Map<string, OpenRun>();
	let listening: Promise<http.Server> | undefined;

	// Undefined means the server gave no answer, so the same request goes out
	// again.
	async function postCommand(
		run: OpenRun,
		request: MachineCommandRequest,
	): Promise<MachineCommandAnswer["answer"] | undefined> {
		const path = pathOf(machineApi.command, { runId: run.runId });
		const traceId = newId.trace();
		let response: Response;
		let body: unknown;
		try {
			response = await transport.fetch(new URL(path, serverUrl), {
				method: "POST",
				headers: {
					...headers,
					[traceIdHeader]: traceId,
					"content-type": "application/json",
				},
				body: JSON.stringify(request),
				redirect: "error",
				requestClass: "control-post",
				signal: run.signal,
			});
			body = await response.json().catch((error: unknown) => {
				if (response.ok) throw error;
				return undefined;
			});
		} catch (error) {
			run.signal.throwIfAborted();
			log.error("machine.post_failed", { path, traceId, error });
			return undefined;
		}
		const { status } = response;
		if (status === 429 || status >= 500) {
			log.error("machine.post_failed", { path, traceId, status });
			return undefined;
		}
		if (!response.ok) {
			log.error("machine.post_refused", { path, traceId, status });
			const reason = ApiError.safeParse(body).data?.error.message;
			throw new Error(
				`Pupa did not take this request (HTTP ${status}).${reason === undefined ? "" : ` ${reason}`}`,
			);
		}
		return MachineCommandAnswer.parse(body).answer;
	}

	async function ownersAnswer(run: OpenRun, command: OwnerCommand) {
		const request: MachineCommandRequest = {
			command: { ...command, reason: scrubberOf(run)(command.reason) },
			...(run.epoch === undefined ? {} : { epoch: run.epoch }),
		};
		for (;;) {
			const answer = await postCommand(run, request);
			if (answer !== undefined && answer !== "waiting") return answer;
			await sleep(pollMs, undefined, { signal: run.signal });
		}
	}

	async function runAllowed(
		run: OpenRun,
		{ command: { id, command, cwd }, directory }: AskedCommand,
	): Promise<ToolReply> {
		const { rootPath } = run.workspace;
		// The agent may have put a link in its place while the owner was reading.
		if (directoryInside(rootPath, cwd ?? ".") !== directory) {
			throw new Error("The directory changed after the owner was asked.");
		}
		const { env, blocked } = await environmentOf(run, directory);
		run.signal.throwIfAborted();
		run.emit({
			kind: "tool",
			callId: id,
			tool: ownerToolName,
			summary: clipSummary(command),
		});
		let ok = false;
		try {
			const { code, output, overtime } = await runOwnerCommand({
				command,
				cwd: directory,
				env,
				blocked,
				signal: run.signal,
				limitMs,
				childrenDir,
			});
			ok = code === 0;
			log.info("machine.owner_command_ran", {
				runId: run.runId,
				commandId: id,
				code,
			});
			let status = `Exit code ${code}.`;
			if (overtime) {
				status = `The command was still running after ${limitMs / 60_000} minutes, so it was stopped.`;
			} else if (code === null) {
				status = "The command was stopped before it finished.";
			}
			return {
				text: `The owner allowed this command and it ran once. ${status}\n${output}`.trim(),
				failed: !ok,
			};
		} finally {
			run.emit({ kind: "tool-result", callId: id, ok });
		}
	}

	async function settle(run: OpenRun, asked: AskedCommand): Promise<ToolReply> {
		try {
			await environmentOf(run, asked.directory);
		} catch (error) {
			return {
				text: `The command did not run, and the owner was not asked. ${problemOf(run, error)}`,
				failed: true,
			};
		}
		try {
			const answer = await ownersAnswer(run, asked.command);
			log.info("machine.owner_command_answered", {
				runId: run.runId,
				commandId: asked.command.id,
				answer,
			});
			switch (answer) {
				case "allowed":
					return await runAllowed(run, asked);
				case "refused":
					return {
						text: `The owner refused this command, so it did not run. ${goOn}`,
						failed: false,
					};
				case "parked":
					return {
						text: `The owner has not answered yet, so the command did not run. The request stays open, and a later yes starts you again in a new run. ${goOn}`,
						failed: false,
					};
				default: {
					const _exhaustive: never = answer;
					return _exhaustive;
				}
			}
		} catch (error) {
			return {
				text: `The command did not finish. ${problemOf(run, error)}`,
				failed: true,
			};
		}
	}

	async function callTool(
		run: OpenRun,
		input: Record<string, unknown>,
		response: http.ServerResponse,
		send: (reply: ToolReply) => void,
	): Promise<void> {
		const read = readInput(run.workspace.rootPath, input);
		if (!read.ok) {
			send({ text: `${read.problem} ${inputHelp}`, failed: true });
			return;
		}
		const { command, reason, cwd } = read.asked.command;
		// The room shows no absolute path of a workspace, and the owner has to read
		// exactly what runs.
		if (scrubberOf(run)(command) !== command) {
			send({
				text: `command: it names a workspace by its absolute path. Write the path relative to the directory the command runs in. ${inputHelp}`,
				failed: true,
			});
			return;
		}
		const key = JSON.stringify([command, reason, cwd]);
		let request = run.requests.get(key);
		if (request === undefined) {
			if (run.asked >= ownerCommandLimits.perRun) {
				send({
					text: `This run has already asked for ${ownerCommandLimits.perRun} commands, which is the limit. ${goOn}`,
					failed: true,
				});
				return;
			}
			run.asked += 1;
			request = settle(run, read.asked);
			run.requests.set(key, request);
		}
		const reply = await request;
		// Kept while the program is gone, so its next call gets this result and
		// does not run the command again.
		if (response.destroyed) return;
		send(reply);
		if (run.requests.get(key) === request) run.requests.delete(key);
	}

	async function answerCall(
		run: OpenRun,
		id: string | number,
		{ arguments: input, _meta }: z.infer<typeof ToolCall>,
		response: http.ServerResponse,
	): Promise<void> {
		const progressToken = _meta?.progressToken;
		function event(message: object) {
			return `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", ...message })}\n\n`;
		}
		let progress = 0;
		function beat() {
			response.write(": waiting\n\n");
			if (progressToken === undefined) return;
			progress += 1;
			response.write(
				event({
					method: "notifications/progress",
					params: { progressToken, progress },
				}),
			);
		}
		response.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
		});
		response.write(": waiting\n\n");
		const beats = setInterval(beat, beatMs);
		response.once("close", () => clearInterval(beats));
		await callTool(run, input, response, ({ text, failed }) => {
			clearInterval(beats);
			response.end(
				event({
					id,
					result: { content: [{ type: "text", text }], isError: failed },
				}),
			);
		});
	}

	async function handle(
		request: http.IncomingMessage,
		response: http.ServerResponse,
	): Promise<void> {
		function refuse(status: number) {
			response.writeHead(status, { connection: "close" }).end();
		}
		// A web page always sends its origin, and a name that was pointed at this
		// address after the page loaded shows up in the host.
		if (
			request.headers.origin !== undefined ||
			!fromLoopback(request.headers.host)
		) {
			refuse(403);
			return;
		}
		const token = /^Bearer (.+)$/.exec(
			request.headers.authorization ?? "",
		)?.[1];
		const run = runs.get(
			token === undefined ? (request.url ?? "") : `/${token}`,
		);
		if (run === undefined) {
			refuse(404);
			return;
		}
		if (request.method !== "POST") {
			refuse(405);
			return;
		}
		const body = await readBody(request);
		if (body === undefined) {
			refuse(413);
			return;
		}
		function answer(message: object, status = 200) {
			response
				.writeHead(status, { "content-type": "application/json" })
				.end(JSON.stringify({ jsonrpc: "2.0", ...message }));
		}
		const message = parseMessage(body);
		if (message === undefined) {
			answer(
				{
					id: null,
					error: { code: -32700, message: "Not a JSON-RPC message." },
				},
				400,
			);
			return;
		}
		const { id, method, params } = message;
		if (id === undefined || id === null) {
			response.writeHead(202).end();
			return;
		}
		switch (method) {
			case "initialize":
				answer({
					id,
					result: {
						protocolVersion: params?.protocolVersion ?? "2025-06-18",
						capabilities: { tools: {} },
						serverInfo: { name: ownerToolServer, version: "1.0.0" },
					},
				});
				return;
			case "ping":
				answer({ id, result: {} });
				return;
			case "tools/list":
				answer({ id, result: { tools: [tool] } });
				return;
			case "tools/call": {
				const call = ToolCall.safeParse(params);
				if (call.success) {
					await answerCall(run, id, call.data, response);
					return;
				}
				answer({
					id,
					error: { code: -32602, message: `Call ${ownerToolName}.` },
				});
				return;
			}
			default:
				answer({ id, error: { code: -32601, message: "Method not found." } });
		}
	}

	function listen(): Promise<http.Server> {
		return new Promise((resolve, reject) => {
			const server = http.createServer((request, response) => {
				handle(request, response).catch((error: unknown) => {
					log.error("machine.owner_tool_failed", { error });
					response.destroy();
				});
			});
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => resolve(server));
		});
	}

	return {
		async open(ownerRun) {
			let server: http.Server;
			try {
				listening ??= listen();
				server = await listening;
			} catch (error) {
				listening = undefined;
				log.error("machine.owner_tool_unavailable", { error });
				return undefined;
			}
			const address = server.address();
			if (address === null || typeof address === "string") return undefined;
			const path = `/${randomBytes(32).toString("hex")}`;
			const ended = new AbortController();
			const run: OpenRun = {
				...ownerRun,
				signal: AbortSignal.any([ownerRun.signal, ended.signal]),
				requests: new Map(),
				asked: 0,
			};
			runs.set(path, run);
			return {
				url: `http://127.0.0.1:${address.port}${path}`,
				async close() {
					runs.delete(path);
					ended.abort();
					await Promise.all(run.requests.values());
				},
			};
		},
		close() {
			void listening?.then(
				(server) => {
					server.close();
					server.closeAllConnections();
				},
				() => {},
			);
		},
	};
}
