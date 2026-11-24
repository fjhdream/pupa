import { claudeCodeRunner } from "../server/runners/claude-code.ts";
import { runDesktop } from "./app.ts";

void runDesktop({ runners: { "claude-code": claudeCodeRunner }, show: true });
