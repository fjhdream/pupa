import type { Runners } from "../runner.ts";
import { createAntigravityRunner } from "./antigravity.ts";
import { createClaudeCodeRunner } from "./claude-code.ts";
import { createCodexRunner } from "./codex.ts";
import type { Isolation } from "./confine.ts";
import { createCursorRunner } from "./cursor.ts";

export const runnersForThisComputer = (
	isolation: Isolation,
	workspacesRoot: string,
): Runners => ({
	"claude-code": createClaudeCodeRunner(isolation),
	codex: createCodexRunner(),
	cursor: createCursorRunner(),
	antigravity: createAntigravityRunner({ pathBase: workspacesRoot }),
});
