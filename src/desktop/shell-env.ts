import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

export type ShellEnvironment =
	| { ok: true; env: Record<string, string> }
	| {
			ok: false;
			reason: "spawn-failed" | "timed-out" | "marker-missing" | "empty";
	  };

export const startedFromShell = (env: NodeJS.ProcessEnv) =>
	env.SHLVL !== undefined;

const dropped = new Set(["_", "SHLVL", "PWD", "OLDPWD"]);

export const parseShellEnvironment = (
	output: string,
	marker: string,
): ShellEnvironment => {
	const start = output.indexOf(marker);
	const end = output.lastIndexOf(marker);
	if (start === -1 || end === start) {
		return { ok: false, reason: "marker-missing" };
	}
	const env: Record<string, string> = {};
	for (const entry of output.slice(start + marker.length, end).split("\0")) {
		const separator = entry.indexOf("=");
		if (separator <= 0) continue;
		const key = entry.slice(0, separator);
		if (!dropped.has(key)) env[key] = entry.slice(separator + 1);
	}
	return Object.keys(env).length === 0
		? { ok: false, reason: "empty" }
		: { ok: true, env };
};

export const readLoginShellEnvironment = ({
	shell = process.env.SHELL || "/bin/zsh",
	timeoutMs = 5_000,
}: {
	shell?: string;
	timeoutMs?: number;
} = {}): Promise<ShellEnvironment> =>
	new Promise((resolve) => {
		const marker = `__pupa_env_${randomUUID()}__`;
		const child = spawn(
			shell,
			["-ilc", `printf '%s' ${marker}; env -0; printf '%s' ${marker}`],
			{ stdio: ["ignore", "pipe", "ignore"] },
		);
		const chunks: Buffer[] = [];
		const finish = (result: ShellEnvironment) => {
			clearTimeout(timer);
			resolve(result);
		};
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			finish({ ok: false, reason: "timed-out" });
		}, timeoutMs);
		child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
		child.once("error", () => finish({ ok: false, reason: "spawn-failed" }));
		child.once("close", () =>
			finish(parseShellEnvironment(Buffer.concat(chunks).toString(), marker)),
		);
	});
