import type { MachineToken } from "../../../../packages/contract/src/machine-api.ts";
import type { MachineBundle } from "./bundle.ts";
import type { SandboxErrorCode, SandboxRef, SandboxStep } from "./rows.ts";

export type ModelEnv =
	| { readonly ANTHROPIC_AUTH_TOKEN: string }
	| {
			readonly ANTHROPIC_AUTH_TOKEN: string;
			readonly ANTHROPIC_BASE_URL: string;
	  };

export type LaunchEnv = ModelEnv & { readonly PUPA_SERVER: string };

export interface MachineLaunch {
	bundle: MachineBundle;
	idleExitSeconds: number;
	env: LaunchEnv;
}

export type LaunchOutcome = "started" | "already-running";

export interface LiveSandbox {
	readonly ref: SandboxRef;
	writeToken(token: MachineToken): Promise<void>;
	ensureRunning(launch: MachineLaunch): Promise<LaunchOutcome>;
	destroy(): Promise<void>;
}

export interface RailwaySettings {
	token: string;
	// Set for an account or workspace token. A project token knows its own.
	environmentId?: string;
	destroyAfterIdleMinutes: number;
}

export interface SandboxDriver {
	create(): Promise<LiveSandbox>;
	open(ref: SandboxRef): Promise<LiveSandbox | "gone">;
}

export const failureAt: Readonly<Record<SandboxStep, SandboxErrorCode>> = {
	create: "create-failed",
	open: "network",
	token: "token-failed",
	bundle: "bundle-failed",
	launch: "launch-failed",
	destroy: "unknown",
};

export class SandboxError extends Error {
	override name = "SandboxError";
	readonly code: SandboxErrorCode;
	readonly step: SandboxStep;

	constructor(code: SandboxErrorCode, step: SandboxStep) {
		super(`The sandbox ${step} step failed with ${code}.`);
		this.code = code;
		this.step = step;
	}
}
