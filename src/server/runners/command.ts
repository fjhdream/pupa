import { spawn } from "node:child_process";
import type { RunRequest } from "../runs.ts";

const stderrLimit = 8_000;
const summaryLength = 160;

export type CommandResult = {
	code: number | null;
	stderr: string;
};

export type CommandRun = (options: {
	command: string;
	args: readonly string[];
	cwd: string;
	input: string;
	signal: AbortSignal;
	onLine: (line: string) => void;
	env?: NodeJS.ProcessEnv;
}) => Promise<CommandResult>;

export const taskText = (
	request: Pick<RunRequest, "prompt" | "systemPrompt">,
) =>
	request.systemPrompt === ""
		? request.prompt
		: `${request.systemPrompt}\n\n${request.prompt}`;

export const clipSummary = (text: string) => {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= summaryLength
		? flat
		: `${flat.slice(0, summaryLength - 1)}…`;
};

export type CliRunnerOptions = {
	command?: string;
	run?: CommandRun;
};

export const finishCli = (
	program: string,
	finished: { reply?: string; error?: string },
	outcome: CommandResult,
): { reply: string } => {
	if (
		outcome.code === 0 &&
		finished.error === undefined &&
		finished.reply !== undefined
	) {
		return { reply: finished.reply };
	}
	const stderr = outcome.stderr.trim();
	const reason = finished.error ?? `${program} 退出了，没有留下回复。`;
	const status =
		outcome.code === 0 || outcome.code === null
			? ""
			: `（退出码 ${outcome.code}）`;
	const detail =
		stderr === ""
			? `${reason}${status}`
			: `${reason}${status}\n${stderr.slice(0, 2_000)}`;
	throw new Error(detail);
};

export const isMissingCommand = (error: unknown) =>
	error instanceof Error &&
	"code" in error &&
	(error as NodeJS.ErrnoException).code === "ENOENT";

const stopChild = (child: ReturnType<typeof spawn>) => {
	if (child.pid === undefined) {
		child.kill("SIGTERM");
		return;
	}
	try {
		process.kill(-child.pid, "SIGTERM");
	} catch {
		child.kill("SIGTERM");
	}
};

export const runCommand: CommandRun = ({
	command,
	args,
	cwd,
	input,
	signal,
	onLine,
	env,
}) =>
	new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(signal.reason ?? new Error("aborted"));
			return;
		}
		const child = spawn(command, [...args], {
			cwd,
			stdio: ["pipe", "pipe", "pipe"],
			env: env ?? process.env,
			detached: process.platform !== "win32",
		});
		let stderr = "";
		let buffer = "";
		let settled = false;
		const finish = (settle: () => void) => {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", stop);
			settle();
		};
		const stop = () => stopChild(child);
		signal.addEventListener("abort", stop, { once: true });
		child.once("error", (error) => finish(() => reject(error)));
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
				if (line.trim() !== "") onLine(line);
			}
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			stderr = (stderr + chunk).slice(-stderrLimit);
		});
		child.once("close", (code) => {
			if (buffer.trim() !== "") onLine(buffer);
			finish(() => resolve({ code, stderr }));
		});
		child.stdin.on("error", () => {});
		child.stdin.end(input);
	});
