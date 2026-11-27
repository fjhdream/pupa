import { createClaudeCodeRunner } from "../runtime/runners/claude-code.ts";
import { runDesktop } from "./app.ts";

void runDesktop({
	runners: (isolation) => ({
		"claude-code": createClaudeCodeRunner(isolation),
	}),
	show: true,
});
