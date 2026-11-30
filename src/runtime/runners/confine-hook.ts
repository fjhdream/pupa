import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { fileToolVerdict } from "./confine.ts";

const Input = z.object({
	hook_event_name: z.string().optional(),
	tool_name: z.string(),
	tool_input: z.unknown(),
});

const workspace = (() => {
	const argument = process.argv[2];
	if (typeof argument === "string" && isAbsolute(argument)) return argument;
	process.stderr.write(
		"Pupa could not confine this tool call: the working directory was missing.\n",
	);
	return process.exit(2);
})();

const parsed = (() => {
	try {
		return Input.parse(JSON.parse(readFileSync(0, "utf8")));
	} catch {
		process.stderr.write(
			"Pupa could not read this tool call, so it was refused.\n",
		);
		return process.exit(2);
	}
})();

if (
	parsed.hook_event_name !== undefined &&
	parsed.hook_event_name !== "PreToolUse"
) {
	process.exit(0);
}

const verdict = fileToolVerdict({
	tool: parsed.tool_name,
	input: parsed.tool_input,
	workspace,
	allowOutside: process.argv[3] === "allow-outside",
});
if (verdict.allowed) process.exit(0);

process.stdout.write(
	`${JSON.stringify({
		hookSpecificOutput: {
			hookEventName: "PreToolUse",
			permissionDecision: "deny",
			permissionDecisionReason: verdict.reason,
		},
	})}\n`,
);
