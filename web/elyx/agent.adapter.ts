import type { ProbeProblem, RunnerKind } from "@pupa/contract/events.ts";
import type { Effort, Thinking } from "@pupa/contract/thinking.ts";
import type { ProgramStatus } from "@pupa/contract/web-api.ts";

/** How hard an agent thinks. The boost is ultracode, or Codex's fast tier. */
export function thinking({
	runner = "claude-code",
	effort = "high",
	boost = false,
}: {
	runner?: Exclude<RunnerKind, "cursor">;
	effort?: Effort;
	boost?: boolean;
} = {}): Thinking {
	switch (runner) {
		case "claude-code":
			return { runner, effort, ultracode: boost };
		case "codex":
			return {
				runner,
				modelReasoningEffort: effort,
				serviceTier: boost ? "fast" : null,
			};
		case "antigravity":
			return { runner, effort };
		default: {
			const _exhaustive: never = runner;
			return _exhaustive;
		}
	}
}

/** Whether a program on someone's machine can run. */
export function programStatus({
	scenario = "ready",
}: {
	scenario?: "ready" | "checking" | "offline" | "not-installed" | "logged-out";
} = {}): ProgramStatus {
	function notReady(
		installed: boolean,
		problem: ProbeProblem,
		hint: string,
	): ProgramStatus {
		return {
			state: "not-ready",
			installed,
			loggedIn: false,
			problem,
			hint,
		};
	}
	switch (scenario) {
		case "ready":
			return { state: "ready", installed: true, loggedIn: true };
		case "checking":
		case "offline":
			return { state: scenario };
		case "not-installed":
			return notReady(false, "missing", "没有安装这个程序。");
		case "logged-out":
			return notReady(true, "logged-out", "这个程序还没有登录。");
		default: {
			const _exhaustive: never = scenario;
			return _exhaustive;
		}
	}
}
