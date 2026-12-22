import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import type { RunStep } from "../../../packages/contract/src/events.ts";
import {
	cleanImageName,
	modalityOf,
} from "../../../packages/contract/src/images.ts";
import type { RunImage } from "../runner.ts";
import {
	clipSummary,
	forgetChild,
	rememberChild,
	spawnTarget,
	stopChild,
} from "./command.ts";

const stderrLimit = 8_000;
const closeGraceMs = 1_000;

export const MAX_PERMISSION_FOLLOW_UPS = 2;

export function permissionDeniedFollowUpPrompt(finalTurn: boolean): string {
	if (finalTurn) {
		return "Your previous tool call was denied because this non-interactive session cannot prompt for permission. Do not retry the denied action. Do not call any more tools. Reply now in the language of the message that mentioned you, summarizing what you completed and what could not be run due to permissions.";
	}
	return "Your previous tool call was denied because this non-interactive session cannot prompt for permission. Do not retry the denied action. Continue with allowed alternatives if possible, or reply directly in the language of the message that mentioned you, summarizing what you completed and what could not be run due to permissions.";
}

export type AcpContentBlock =
	| { type: "text"; text: string }
	| { type: "image"; mimeType: string; data: string }
	| { type: "audio"; mimeType: string; data: string }
	| {
			type: "resource_link";
			uri: string;
			name: string;
			mimeType: string;
	  }
	| {
			type: "resource";
			resource:
				| { uri: string; mimeType: string; blob: string }
				| { uri: string; mimeType: string; text: string };
	  };

export type AcpConfigOption = {
	id: string;
	options?: readonly unknown[];
};

export type AcpTransport = {
	send: (message: Record<string, unknown>) => void;
	onMessage: (handler: (message: unknown) => void) => void;
	onExit: (
		handler: (outcome: {
			code: number | null;
			stderr: string;
			error?: unknown;
		}) => void,
	) => void;
	close: () => void;
};

export type AcpSpawn = (options: {
	command: string;
	args: readonly string[];
	cwd: string;
	env?: NodeJS.ProcessEnv;
	blocked?: readonly string[];
	signal: AbortSignal;
	childrenDir?: string;
}) => AcpTransport;

export const fileUriForName = (name: string): string =>
	`file:///attachments/${encodeURIComponent(cleanImageName(name))}`;

export const acpContentBlocks = (
	prompt: string,
	attachments: readonly RunImage[],
): AcpContentBlock[] => [
	{ type: "text", text: prompt },
	...attachments.map((item): AcpContentBlock => {
		if (item.delivery === "native-link") {
			return {
				type: "resource_link",
				uri: pathToFileURL(item.path).href,
				name: item.name,
				mimeType: item.mediaType,
			};
		}
		const modality = modalityOf(item.mediaType);
		switch (modality) {
			case "image":
				return {
					type: "image",
					mimeType: item.mediaType,
					data: readFileSync(item.path).toString("base64"),
				};
			case "audio":
				return {
					type: "audio",
					mimeType: item.mediaType,
					data: readFileSync(item.path).toString("base64"),
				};
			case "pdf":
			case "video":
				return {
					type: "resource",
					resource: {
						uri: fileUriForName(item.name),
						mimeType: item.mediaType,
						blob: readFileSync(item.path).toString("base64"),
					},
				};
			case "text":
				return {
					type: "resource",
					resource: {
						uri: fileUriForName(item.name),
						mimeType: item.mediaType,
						text: readFileSync(item.path, "utf8"),
					},
				};
			default: {
				const _exhaustive: never = modality;
				return _exhaustive;
			}
		}
	}),
];

const collectOptionValues = (entries: readonly unknown[]): string[] => {
	const values: string[] = [];
	for (const entry of entries) {
		if (typeof entry === "string") {
			values.push(entry);
			continue;
		}
		if (entry === null || typeof entry !== "object") continue;
		const record = entry as { value?: unknown; options?: unknown };
		if (typeof record.value === "string") values.push(record.value);
		if (Array.isArray(record.options)) {
			values.push(...collectOptionValues(record.options));
		}
	}
	return values;
};

export const configOptionValues = (
	configOptions: readonly AcpConfigOption[],
	configId: string,
): string[] => {
	const found = configOptions.find((option) => option.id === configId);
	if (found === undefined || !Array.isArray(found.options)) return [];
	return collectOptionValues(found.options);
};

const JsonRpcMessage = z.object({
	id: z.union([z.number(), z.string()]).optional(),
	method: z.string().optional(),
	params: z.unknown().optional(),
	result: z.unknown().optional(),
	error: z
		.object({
			code: z.number().optional(),
			message: z.string().optional(),
			data: z.unknown().optional(),
		})
		.optional(),
});

const PermissionParams = z.object({
	options: z
		.array(
			z.object({
				optionId: z.string(),
				kind: z.string().optional(),
			}),
		)
		.optional(),
});

const SessionUpdateParams = z.object({
	update: z.object({
		sessionUpdate: z.string(),
		content: z.unknown().optional(),
		toolCallId: z.string().optional(),
		name: z.string().optional(),
		title: z.string().optional(),
		kind: z.string().optional(),
		status: z.string().optional(),
		rawInput: z.unknown().optional(),
		args: z.unknown().optional(),
	}),
});

const ConfigOptionShape = z.object({
	id: z.string(),
	options: z.array(z.unknown()).optional(),
});

const extractConfigOptions = (value: unknown): AcpConfigOption[] => {
	if (value === null || typeof value !== "object") return [];
	const raw = (value as { configOptions?: unknown }).configOptions;
	if (!Array.isArray(raw)) return [];
	const parsed: AcpConfigOption[] = [];
	for (const item of raw) {
		const checked = ConfigOptionShape.safeParse(item);
		if (checked.success) parsed.push(checked.data);
	}
	return parsed;
};

const nonEmpty = (value: string | undefined): string | undefined => {
	if (value === undefined) return undefined;
	const trimmed = value.trim();
	return trimmed === "" ? undefined : trimmed;
};

const inputSummary = (rawInput: unknown): string => {
	if (rawInput === undefined || rawInput === null) return "";
	if (typeof rawInput === "string") return clipSummary(rawInput);
	try {
		return clipSummary(JSON.stringify(rawInput));
	} catch {
		return "";
	}
};

const chunkText = (content: unknown): string => {
	if (content === null || content === undefined) return "";
	if (typeof content === "object" && !Array.isArray(content)) {
		const block = content as { type?: unknown; text?: unknown };
		return block.type === "text" && typeof block.text === "string"
			? block.text
			: "";
	}
	if (Array.isArray(content)) {
		return content.map(chunkText).join("");
	}
	return "";
};

export const createAcpUpdateMapper = () => {
	let reply = "";
	let sequence = 0;
	let messageTextVersion = 0;
	const opened = new Set<string>();
	const closed = new Set<string>();
	const push = (params: unknown): RunStep[] => {
		const parsed = SessionUpdateParams.safeParse(params);
		if (!parsed.success) return [];
		const update = parsed.data.update;
		if (update.sessionUpdate === "agent_message_chunk") {
			const text = chunkText(update.content);
			reply += text;
			if (text.trim() !== "") {
				messageTextVersion += 1;
			}
			return [];
		}
		if (
			update.sessionUpdate !== "tool_call" &&
			update.sessionUpdate !== "tool_call_update"
		) {
			return [];
		}
		sequence += 1;
		const callId = update.toolCallId ?? `acp-${sequence}`;
		const steps: RunStep[] = [];
		if (!opened.has(callId)) {
			opened.add(callId);
			const name = nonEmpty(update.name);
			const kind = nonEmpty(update.kind);
			const title = nonEmpty(update.title);
			const tool = name ?? kind ?? title ?? "tool";
			const summary =
				title !== undefined && title !== tool
					? clipSummary(title)
					: inputSummary(update.rawInput ?? update.args);
			steps.push({ kind: "tool", callId, tool, summary });
		}
		const status = update.status?.toLowerCase();
		const succeeded =
			status === "completed" || status === "done" || status === "succeeded";
		const failed =
			status === "failed" || status === "error" || status === "cancelled";
		if ((succeeded || failed) && !closed.has(callId)) {
			closed.add(callId);
			steps.push({
				kind: "tool-result",
				callId,
				ok: succeeded,
			});
		}
		return steps;
	};
	return {
		push,
		reply: () => reply,
		resetReply: () => {
			reply = "";
		},
		textVersion: () => messageTextVersion,
	};
};

const rpcErrorDetail = (error: {
	code?: number;
	message?: string;
	data?: unknown;
}): string => {
	const base = nonEmpty(error.message) ?? "ACP 请求失败";
	if (typeof error.data === "string" && error.data.trim() !== "") {
		return `${base}: ${error.data.trim()}`;
	}
	if (error.data !== null && typeof error.data === "object") {
		const record = error.data as { details?: unknown; message?: unknown };
		const extra =
			typeof record.details === "string"
				? record.details.trim()
				: typeof record.message === "string"
					? record.message.trim()
					: "";
		if (extra !== "" && !base.includes(extra)) return `${base}: ${extra}`;
	}
	return base;
};

const rejectPermissionOutcome = (params: unknown) => {
	const parsed = PermissionParams.safeParse(params);
	const rejectOption = parsed.success
		? parsed.data.options?.find((option) => option.kind?.includes("reject"))
		: undefined;
	return rejectOption === undefined
		? { outcome: "cancelled" }
		: { outcome: "selected", optionId: rejectOption.optionId };
};

export const spawnAcpProcess: AcpSpawn = ({
	command,
	args,
	cwd,
	env,
	blocked = [cwd],
	signal,
	childrenDir,
}) => {
	const childEnv = env ?? process.env;
	const target = spawnTarget(command, args, process.platform, {
		cwd,
		env: childEnv,
		blocked,
	});
	const child = spawn(target.command, target.args, {
		cwd,
		stdio: ["pipe", "pipe", "pipe"],
		env: childEnv,
		detached: process.platform !== "win32",
		windowsVerbatimArguments: target.verbatim,
	});
	let stderr = "";
	let buffer = "";
	let closed = false;
	let exited = false;
	let killTimer: ReturnType<typeof setTimeout> | undefined;
	let messageHandler: ((message: unknown) => void) | undefined;
	let exitHandler:
		| ((outcome: {
				code: number | null;
				stderr: string;
				error?: unknown;
		  }) => void)
		| undefined;
	const pendingMessages: unknown[] = [];
	let pendingExit:
		| { code: number | null; stderr: string; error?: unknown }
		| undefined;

	const emitMessage = (line: string) => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		if (messageHandler !== undefined) messageHandler(parsed);
		else pendingMessages.push(parsed);
	};

	const emitExit = (outcome: {
		code: number | null;
		stderr: string;
		error?: unknown;
	}) => {
		if (exited) return;
		exited = true;
		if (killTimer !== undefined) {
			clearTimeout(killTimer);
			killTimer = undefined;
		}
		signal.removeEventListener("abort", onAbort);
		if (exitHandler !== undefined) exitHandler(outcome);
		else pendingExit = outcome;
	};

	const killNow = () => stopChild(child, { cwd, env: childEnv, blocked });
	const onAbort = () => killNow();
	signal.addEventListener("abort", onAbort, { once: true });
	if (child.pid !== undefined) rememberChild(child.pid, command, childrenDir);

	child.once("error", (error) => {
		if (child.pid !== undefined) forgetChild(child.pid, childrenDir);
		emitExit({ code: null, stderr, error });
	});
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		buffer += chunk;
		for (
			let end = buffer.indexOf("\n");
			end !== -1;
			end = buffer.indexOf("\n")
		) {
			const line = buffer.slice(0, end).replace(/\r$/, "");
			buffer = buffer.slice(end + 1);
			if (line.trim() !== "") emitMessage(line);
		}
	});
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		stderr = (stderr + chunk).slice(-stderrLimit);
	});
	child.once("close", (code) => {
		if (child.pid !== undefined) forgetChild(child.pid, childrenDir);
		if (buffer.trim() !== "") emitMessage(buffer.replace(/\r$/, ""));
		buffer = "";
		emitExit({ code, stderr });
	});
	child.stdin.on("error", () => {});

	return {
		send: (message) => {
			if (closed || exited) return;
			child.stdin.write(`${JSON.stringify(message)}\n`);
		},
		onMessage: (handler) => {
			messageHandler = handler;
			while (pendingMessages.length > 0) {
				const next = pendingMessages.shift();
				if (next !== undefined) handler(next);
			}
		},
		onExit: (handler) => {
			exitHandler = handler;
			if (pendingExit !== undefined) handler(pendingExit);
		},
		close: () => {
			if (closed) return;
			closed = true;
			signal.removeEventListener("abort", onAbort);
			if (exited) return;
			if (signal.aborted) {
				killNow();
				return;
			}
			try {
				child.stdin.end();
			} catch {
				// stdin may already be destroyed
			}
			killTimer = setTimeout(() => {
				if (!exited) killNow();
			}, closeGraceMs);
			killTimer.unref();
		},
	};
};

export interface AcpMcpServer {
	readonly type: "http";
	readonly name: string;
	readonly url: string;
	readonly headers: readonly [];
}

function allowPermissionOutcome(params: unknown) {
	const parsed = PermissionParams.safeParse(params);
	const once = parsed.success
		? parsed.data.options?.find((option) => option.kind === "allow_once")
		: undefined;
	return once === undefined
		? undefined
		: { outcome: "selected", optionId: once.optionId };
}

export type AcpSessionOptions = {
	program: string;
	command: string;
	args: readonly string[];
	cwd: string;
	env?: NodeJS.ProcessEnv;
	blocked?: readonly string[];
	signal: AbortSignal;
	childrenDir?: string;
	sessionMeta?: Record<string, unknown>;
	prompt: readonly AcpContentBlock[];
	mcpServers?: readonly AcpMcpServer[];
	// Whether this request is for a tool that is safe to call unasked. Every
	// other request is still rejected.
	allowsPermission?: (params: unknown) => boolean;
	// Changes a program's `session/update` before it becomes steps. Undefined
	// leaves the update out.
	reviseUpdate?: (params: unknown) => unknown;
	emit: (step: RunStep) => void;
	configureSession?: (session: {
		sessionId: string;
		configOptions: readonly AcpConfigOption[];
		setConfigOption: (
			configId: string,
			value: string,
		) => Promise<readonly AcpConfigOption[]>;
	}) => Promise<void>;
	spawn?: AcpSpawn;
};

export const runAcpSession = async ({
	program,
	command,
	args,
	cwd,
	env,
	blocked,
	signal,
	childrenDir,
	sessionMeta,
	prompt,
	mcpServers = [],
	allowsPermission,
	reviseUpdate = (params) => params,
	emit,
	configureSession,
	spawn: spawnTransport = spawnAcpProcess,
}: AcpSessionOptions): Promise<{ reply: string }> => {
	if (signal.aborted) {
		throw signal.reason ?? new Error("aborted");
	}
	const transport = spawnTransport({
		command,
		args,
		cwd,
		env,
		blocked,
		signal,
		childrenDir,
	});
	let nextId = 1;
	const pending = new Map<
		number,
		{ resolve: (value: unknown) => void; reject: (error: unknown) => void }
	>();
	let exitedError: unknown;
	const updates = createAcpUpdateMapper();
	let permissionRejectedAtTextVersion = -1;

	const rejectAll = (error: unknown) => {
		exitedError ??= error;
		for (const waiter of pending.values()) waiter.reject(error);
		pending.clear();
	};

	const onAbort = () => {
		const reason = signal.reason ?? new Error("aborted");
		transport.close();
		rejectAll(reason);
	};
	signal.addEventListener("abort", onAbort, { once: true });

	transport.onExit(({ code, stderr, error }) => {
		if (error !== undefined) {
			rejectAll(error);
			return;
		}
		const trimmed = stderr.trim();
		const status = code === 0 || code === null ? "" : `（退出码 ${code}）`;
		const base = `${program} 退出了，没有完成会话。${status}`;
		const detail =
			trimmed === "" ? base : `${base}\n${trimmed.slice(0, 2_000)}`;
		rejectAll(new Error(detail));
	});

	transport.onMessage((raw) => {
		const parsed = JsonRpcMessage.safeParse(raw);
		if (!parsed.success) return;
		const message = parsed.data;
		if (message.method !== undefined && message.id !== undefined) {
			if (message.method === "session/request_permission") {
				const allowed =
					allowsPermission?.(message.params) === true
						? allowPermissionOutcome(message.params)
						: undefined;
				if (allowed !== undefined) {
					transport.send({
						jsonrpc: "2.0",
						id: message.id,
						result: { outcome: allowed },
					});
					return;
				}
				transport.send({
					jsonrpc: "2.0",
					id: message.id,
					result: { outcome: rejectPermissionOutcome(message.params) },
				});
				permissionRejectedAtTextVersion = updates.textVersion();
				return;
			}
			transport.send({
				jsonrpc: "2.0",
				id: message.id,
				error: {
					code: -32601,
					message: `Method not supported: ${message.method}`,
				},
			});
			return;
		}
		if (message.method === "session/update") {
			for (const step of updates.push(reviseUpdate(message.params))) emit(step);
			return;
		}
		if (typeof message.id === "number") {
			const waiter = pending.get(message.id);
			if (waiter === undefined) return;
			pending.delete(message.id);
			if (message.error !== undefined) {
				waiter.reject(new Error(rpcErrorDetail(message.error)));
			} else {
				waiter.resolve(message.result);
			}
		}
	});

	const requestRpc = (
		method: string,
		params: Record<string, unknown>,
	): Promise<unknown> => {
		if (signal.aborted) {
			return Promise.reject(signal.reason ?? new Error("aborted"));
		}
		if (exitedError !== undefined) {
			return Promise.reject(exitedError);
		}
		const id = nextId++;
		return new Promise((resolve, reject) => {
			pending.set(id, { resolve, reject });
			transport.send({ jsonrpc: "2.0", id, method, params });
		});
	};

	try {
		await requestRpc("initialize", {
			protocolVersion: 1,
			clientCapabilities: {},
			clientInfo: { name: "pupa", version: "1.0.0" },
		});
		const created = await requestRpc("session/new", {
			cwd,
			mcpServers,
			...(sessionMeta === undefined ? {} : { _meta: sessionMeta }),
		});
		const sessionId =
			created !== null &&
			typeof created === "object" &&
			typeof (created as { sessionId?: unknown }).sessionId === "string"
				? (created as { sessionId: string }).sessionId
				: "";
		if (sessionId === "") {
			throw new Error(`${program} 没有返回有效的 ACP sessionId。`);
		}
		const initialConfigOptions = extractConfigOptions(created);
		if (configureSession !== undefined) {
			await configureSession({
				sessionId,
				configOptions: initialConfigOptions,
				setConfigOption: async (configId, value) => {
					const updated = await requestRpc("session/set_config_option", {
						sessionId,
						configId,
						value,
					});
					return extractConfigOptions(updated);
				},
			});
		}
		for (let attempt = 0; attempt <= MAX_PERMISSION_FOLLOW_UPS; attempt += 1) {
			updates.resetReply();
			permissionRejectedAtTextVersion = -1;
			await requestRpc("session/prompt", {
				sessionId,
				prompt:
					attempt === 0
						? prompt
						: [
								{
									type: "text",
									text: permissionDeniedFollowUpPrompt(
										attempt === MAX_PERMISSION_FOLLOW_UPS,
									),
								},
							],
			});
			if (signal.aborted) {
				throw signal.reason ?? new Error("aborted");
			}
			const interruptedByPermission =
				permissionRejectedAtTextVersion !== -1 &&
				permissionRejectedAtTextVersion === updates.textVersion();
			if (!interruptedByPermission || attempt === MAX_PERMISSION_FOLLOW_UPS) {
				break;
			}
		}
		const reply = updates.reply();
		if (reply.trim() === "") {
			throw new Error(`${program} 结束了，但没有写出回复。`);
		}
		return { reply };
	} finally {
		signal.removeEventListener("abort", onAbort);
		transport.close();
	}
};
