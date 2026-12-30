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
	type ChildOptions,
	type ChildOutcome,
	superviseChild,
} from "./child-process.ts";
import { cliFailure, clipSummary } from "./command.ts";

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

// The handlers have to be set in the tick that starts the process, before it
// can say anything.
export interface AcpTransport {
	send: (message: Record<string, unknown>) => void;
	onMessage: (handler: (message: unknown) => void) => void;
	onExit: (handler: (outcome: ChildOutcome) => void) => void;
	// Resolves when the process has ended.
	close: () => Promise<void> | void;
}

export type AcpSpawn = (options: ChildOptions) => AcpTransport;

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

export function spawnAcpProcess(options: ChildOptions): AcpTransport {
	let handle: ((message: unknown) => void) | undefined;
	let closing: Promise<void> | undefined;
	const child = superviseChild(options, (line) => {
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			// Some programs print plain text between their messages.
			return;
		}
		handle?.(message);
	});

	async function close() {
		let grace: NodeJS.Timeout | undefined;
		if (options.signal.aborted) {
			child.stop();
		} else {
			child.stdin.end();
			grace = setTimeout(child.stop, closeGraceMs);
			grace.unref();
		}
		await child.ended;
		clearTimeout(grace);
	}

	return {
		send: (message) => {
			if (closing === undefined) {
				child.stdin.write(`${JSON.stringify(message)}\n`);
			}
		},
		onMessage: (handler) => {
			handle = handler;
		},
		onExit: (handler) => {
			void child.ended.then(handler);
		},
		close: () => {
			closing ??= close();
			return closing;
		},
	};
}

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
	signal.throwIfAborted();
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
		void transport.close();
		rejectAll(signal.reason);
	};
	signal.addEventListener("abort", onAbort, { once: true });

	transport.onExit((outcome) => {
		rejectAll(
			outcome.error ?? cliFailure(outcome, `${program} 退出了，没有完成会话。`),
		);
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

	const requestRpc = async (
		method: string,
		params: Record<string, unknown>,
	): Promise<unknown> => {
		signal.throwIfAborted();
		if (exitedError !== undefined) throw exitedError;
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
			signal.throwIfAborted();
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
		// The next run may start in the same directory as soon as this one is over.
		await transport.close();
	}
};
