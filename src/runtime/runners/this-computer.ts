import type { AgentRunner, Runners } from "../runner.ts";
import type { Isolation } from "./confine.ts";

const onFirstRun = (load: () => Promise<AgentRunner>): AgentRunner => {
	let runner: Promise<AgentRunner> | undefined;
	return async (request, emit) => {
		runner ??= load();
		const run = await runner;
		request.signal.throwIfAborted();
		return run(request, emit);
	};
};

export const runnersForThisComputer = (
	isolation: Isolation,
	workspacesRoot: string,
): Runners => ({
	"claude-code": onFirstRun(async () => {
		const { createClaudeCodeRunner } = await import("./claude-code.ts");
		return createClaudeCodeRunner(isolation);
	}),
	codex: onFirstRun(async () => {
		const { createCodexRunner } = await import("./codex.ts");
		return createCodexRunner();
	}),
	cursor: onFirstRun(async () => {
		const { createCursorRunner } = await import("./cursor.ts");
		return createCursorRunner();
	}),
	antigravity: onFirstRun(async () => {
		const { createAntigravityRunner } = await import("./antigravity.ts");
		return createAntigravityRunner({ pathBase: workspacesRoot });
	}),
});
