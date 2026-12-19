import { setTimeout as sleep } from "node:timers/promises";
import {
	ExecConnectionLimitError,
	RailwayConnectionError,
	RailwayRateLimitError,
	Sandbox,
	SandboxFailedError,
	SandboxNotFoundError,
	SandboxTimeoutError,
} from "railway";
import type { RailwaySettings, SandboxDriver } from "./driver.ts";
import { type SandboxErrorCode, SandboxRef } from "./rows.ts";
import {
	createShellDriver,
	type SandboxShell,
	type ShellSandbox,
} from "./shell-driver.ts";

const goneStatuses = new Set(["DESTROYING", "DESTROYED", "FAILED"]);

function codeOf(error: unknown): SandboxErrorCode | undefined {
	if (error instanceof SandboxNotFoundError) return "gone";
	if (
		error instanceof RailwayRateLimitError ||
		error instanceof ExecConnectionLimitError
	) {
		return "quota";
	}
	if (error instanceof RailwayConnectionError) return "network";
	return undefined;
}

function shellOf(sandbox: Sandbox): SandboxShell {
	return {
		run: async (script, { env, timeoutSec }) => {
			const { exitCode } = await sandbox.exec(script, {
				env: { ...env },
				timeoutSec,
				captureOutput: false,
				ephemeral: true,
			});
			return { exitCode: exitCode ?? -1 };
		},
		write: (path, data, mode) => sandbox.files.write(path, data, { mode }),
		start: async (script, { env, earlyExitMs }) => {
			const handle = sandbox.exec(script, {
				env: { ...env },
				captureOutput: false,
			});
			const result = handle.result();
			result.catch(() => {});
			const ended = await Promise.race([
				result,
				sleep(earlyExitMs, "running" as const),
			]);
			if (ended !== "running") return { exitCode: ended.exitCode ?? -1 };
			await handle.detach();
			return "started";
		},
	};
}

function shellSandbox(sandbox: Sandbox): ShellSandbox {
	return {
		ref: SandboxRef.parse(sandbox.id),
		shell: shellOf(sandbox),
		destroy: () => sandbox.destroy(),
	};
}

export function createRailwayDriver({
	token,
	environmentId,
	destroyAfterIdleMinutes,
}: RailwaySettings): SandboxDriver {
	const client = {
		token,
		...(environmentId === undefined
			? { authType: "project-token" as const }
			: { environmentId }),
		// Each exec opens and closes its own socket, so none stays open to a
		// sandbox that should go to sleep.
		execSocketPool: false as const,
	};
	return createShellDriver({
		create: async () => {
			try {
				return shellSandbox(
					await Sandbox.create(Sandbox.template().withPackages("socat"), {
						...client,
						sleepAfterIdleMinutes: 1,
						destroyAfterIdleMinutes,
					}),
				);
			} catch (error) {
				// A sandbox that never became ready still exists, and no row will
				// ever name it.
				if (
					error instanceof SandboxFailedError ||
					(error instanceof SandboxTimeoutError && error.resource === "sandbox")
				) {
					await Sandbox.connect(error.id, client)
						.then((sandbox) => sandbox.destroy())
						.catch(() => {
							// Its idle limit destroys it in the end.
						});
				}
				throw error;
			}
		},
		open: async (ref) => {
			try {
				const sandbox = await Sandbox.connect(ref, client);
				return goneStatuses.has(sandbox.status)
					? "gone"
					: shellSandbox(sandbox);
			} catch (error) {
				if (error instanceof SandboxNotFoundError) return "gone";
				throw error;
			}
		},
		codeOf,
	});
}
