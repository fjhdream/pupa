import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
	failureAt,
	type LaunchEnv,
	type LaunchOutcome,
	type LiveSandbox,
	type MachineLaunch,
	type SandboxDriver,
	SandboxError,
} from "./driver.ts";
import type { SandboxErrorCode, SandboxRef, SandboxStep } from "./rows.ts";
import {
	launchExit,
	launchScript,
	tokenScript,
	unpackScript,
} from "./scripts.ts";

type Env = Readonly<Record<string, string>>;

export interface SandboxShell {
	run(
		script: string,
		options: { env?: Env; timeoutSec: number },
	): Promise<{ exitCode: number }>;
	write(path: string, data: string, mode: number): Promise<void>;
	start(
		script: string,
		options: { env: LaunchEnv; earlyExitMs: number },
	): Promise<"started" | { exitCode: number }>;
}

export interface ShellSandbox {
	readonly ref: SandboxRef;
	readonly shell: SandboxShell;
	destroy(): Promise<void>;
}

type Step = <T>(step: SandboxStep, work: () => Promise<T>) => Promise<T>;

type Retry = <T>(work: () => Promise<T>) => Promise<T>;

function liveOver(
	{ ref, shell, destroy }: ShellSandbox,
	{
		at,
		retryWhileWaking,
		earlyExitMs,
	}: { at: Step; retryWhileWaking: Retry; earlyExitMs: number },
): LiveSandbox {
	async function start({ bundle, idleExitSeconds, env }: MachineLaunch) {
		const script = launchScript(bundle.sha256, idleExitSeconds);
		return retryWhileWaking(() =>
			at("launch", () => shell.start(script, { env, earlyExitMs })),
		);
	}
	async function install({ bundle }: MachineLaunch) {
		const upload = `/tmp/pupa-bundle-${bundle.sha256}-${randomBytes(6).toString("hex")}.json`;
		await at("bundle", () => shell.write(upload, bundle.filesJson, 0o644));
		const unpacked = await at("bundle", () =>
			shell.run(unpackScript(bundle.sha256, upload), { timeoutSec: 300 }),
		);
		if (unpacked.exitCode !== 0) {
			throw new SandboxError("bundle-failed", "bundle");
		}
	}
	return {
		ref,
		writeToken: async (token) => {
			const written = await at("token", () =>
				shell.run(tokenScript(), {
					env: { PUPA_MACHINE_TOKEN: token },
					timeoutSec: 60,
				}),
			);
			if (written.exitCode !== 0) {
				throw new SandboxError("token-failed", "token");
			}
		},
		ensureRunning: async (launch): Promise<LaunchOutcome> => {
			let started = await start(launch);
			if (started !== "started" && started.exitCode === launchExit.noBundle) {
				await install(launch);
				started = await start(launch);
			}
			if (started === "started") return "started";
			switch (started.exitCode) {
				case 0:
					return "started";
				case launchExit.alreadyRunning:
					return "already-running";
				case launchExit.noBundle:
					throw new SandboxError("bundle-failed", "launch");
				case launchExit.noToken:
					throw new SandboxError("token-failed", "launch");
				default:
					throw new SandboxError("launch-failed", "launch");
			}
		},
		destroy: () => at("destroy", destroy),
	};
}

export function createShellDriver({
	create,
	open,
	codeOf = () => undefined,
	earlyExitMs = 3_000,
	wakingRetryDelaysMs = [1_000, 2_000, 3_000, 4_000, 5_000],
	pause = (ms) => sleep(ms),
}: {
	create(): Promise<ShellSandbox>;
	open(ref: SandboxRef): Promise<ShellSandbox | "gone">;
	codeOf?: (error: unknown) => SandboxErrorCode | undefined;
	earlyExitMs?: number;
	wakingRetryDelaysMs?: readonly number[];
	pause?: (ms: number) => Promise<unknown>;
}): SandboxDriver {
	async function at<T>(step: SandboxStep, work: () => Promise<T>) {
		try {
			return await work();
		} catch (error) {
			if (error instanceof SandboxError) throw error;
			throw new SandboxError(codeOf(error) ?? failureAt[step], step);
		}
	}
	async function retryWhileWaking<T>(work: () => Promise<T>): Promise<T> {
		for (const delayMs of wakingRetryDelaysMs) {
			try {
				return await work();
			} catch (error) {
				const unreachable =
					error instanceof SandboxError && error.code === "network";
				if (!unreachable) throw error;
				await pause(delayMs);
			}
		}
		return work();
	}
	const options = { at, retryWhileWaking, earlyExitMs };
	return {
		create: async () => liveOver(await at("create", create), options),
		open: async (ref) => {
			const found = await at("open", () => open(ref));
			return found === "gone" ? "gone" : liveOver(found, options);
		},
	};
}
