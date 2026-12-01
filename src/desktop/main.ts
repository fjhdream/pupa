import { createAntigravityRunner } from "../runtime/runners/antigravity.ts";
import { createClaudeCodeRunner } from "../runtime/runners/claude-code.ts";
import { createCodexRunner } from "../runtime/runners/codex.ts";
import { createCursorRunner } from "../runtime/runners/cursor.ts";
import { runDesktop } from "./app.ts";

void runDesktop({
	runners: (isolation) => ({
		"claude-code": createClaudeCodeRunner(isolation),
		codex: createCodexRunner(),
		cursor: createCursorRunner(),
		antigravity: createAntigravityRunner(),
	}),
	show: true,
});
