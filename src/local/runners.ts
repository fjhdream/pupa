import type { Runners } from "../runtime/runner.ts";
import { createAntigravityRunner } from "../runtime/runners/antigravity.ts";
import { createClaudeCodeRunner } from "../runtime/runners/claude-code.ts";
import { createCodexRunner } from "../runtime/runners/codex.ts";
import type { Isolation } from "../runtime/runners/confine.ts";
import { createCursorRunner } from "../runtime/runners/cursor.ts";

export const runnersForThisComputer = (
	isolation: Isolation,
	workspacesRoot: string,
): Runners => ({
	"claude-code": createClaudeCodeRunner(isolation),
	codex: createCodexRunner(),
	cursor: createCursorRunner(),
	antigravity: createAntigravityRunner({ pathBase: workspacesRoot }),
});
