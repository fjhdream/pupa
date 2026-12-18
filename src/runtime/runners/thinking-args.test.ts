import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { RunRequest } from "../runner.ts";
import { executionWorkspace } from "../workspace.ts";
import { createClaudeCodeRunner } from "./claude-code.ts";
import { codexArgs } from "./codex.ts";
import type { CommandRun } from "./command.ts";
import type { Isolation } from "./confine.ts";
import { cursorArgs } from "./cursor.ts";

const isolation: Isolation = {
	denyRead: [],
	allowRead: [],
	allowDomains: [],
	allowEnv: [],
};

const base = (model: RunRequest["model"]): RunRequest => ({
	prompt: "Ship the fix.",
	systemPrompt: "You are the agent in this room.",
	workspace: executionWorkspace({ rootPath: "/work/app" }),
	model,
	signal: new AbortController().signal,
});

test("codex receives effort and fast as separate config overrides", () => {
	const args = codexArgs({
		...base("gpt-6.1-sol"),
		thinking: {
			runner: "codex",
			modelReasoningEffort: "high",
			serviceTier: "fast",
		},
	});
	const exec = args.indexOf("exec");
	assert.ok(exec > args.indexOf("-c"));
	assert.ok(args.includes("model_reasoning_effort=high"));
	assert.ok(args.includes("service_tier=fast"));
	assert.equal(args.includes("minimal"), false);
	assert.equal(args.includes("none"), false);
});

test("codex passes ultrafast as service_tier and omits it when unset", () => {
	const ultrafast = codexArgs({
		...base("gpt-6.2-sol"),
		thinking: {
			runner: "codex",
			modelReasoningEffort: null,
			serviceTier: "ultrafast",
		},
	});
	assert.ok(ultrafast.includes("service_tier=ultrafast"));
	assert.equal(ultrafast.includes("service_tier=fast"), false);
	const exec = ultrafast.indexOf("exec");
	assert.ok(exec > ultrafast.indexOf("-c"));
	const cleared = codexArgs({
		...base("gpt-6.1-sol"),
		thinking: {
			runner: "codex",
			modelReasoningEffort: "medium",
			serviceTier: null,
		},
	});
	assert.ok(cleared.includes("model_reasoning_effort=medium"));
	assert.equal(cleared.includes("service_tier=fast"), false);
	assert.equal(cleared.includes("service_tier=ultrafast"), false);
});

test("codex omits an unset effort and an unset service tier", () => {
	const args = codexArgs({
		...base("gpt-7-test"),
		thinking: {
			runner: "codex",
			modelReasoningEffort: null,
			serviceTier: null,
		},
	});
	assert.equal(args[args.indexOf("--model") + 1], "gpt-7-test");
	assert.equal(args.includes("-c"), false);
	assert.equal(args.includes("model_reasoning_effort=medium"), false);
});

test("cursor passes only the base model id", () => {
	const bare = cursorArgs(base("grok-4.7-build-fast"));
	assert.equal(bare[bare.indexOf("--model") + 1], "grok-4.7-build-fast");
	const stale = cursorArgs({
		...base("grok-4.7"),
		thinking: {
			runner: "cursor",
			reasoningEffort: "xhigh",
			fast: true,
		},
	});
	assert.equal(stale[stale.indexOf("--model") + 1], "grok-4.7");
	assert.equal(stale.includes("--effort"), false);
	assert.equal(stale.includes("--fast"), false);
	assert.equal(stale.includes("reasoning_effort"), false);
	assert.equal(
		stale.some((arg) => arg !== "grok-4.7" && arg.includes("grok-4.7")),
		false,
	);
	const composer = cursorArgs(base("composer-2.5"));
	assert.equal(composer[composer.indexOf("--model") + 1], "composer-2.5");
});

test("claude passes --effort and writes ultracode into the session settings", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pupa-think-")));
	const seen: { args: string[]; settings: string } = { args: [], settings: "" };
	const run: CommandRun = async (options) => {
		seen.args = [...options.args];
		const settings = options.args[options.args.indexOf("--settings") + 1] ?? "";
		seen.settings = readFileSync(settings, "utf8");
		return {
			code: 0,
			stderr: "",
		};
	};
	try {
		await createClaudeCodeRunner(isolation, { run })(
			{
				...base("opus"),
				workspace: executionWorkspace({ rootPath: root }),
				thinking: {
					runner: "claude-code",
					effort: "xhigh",
					ultracode: true,
				},
			},
			() => {},
		).catch(() => undefined);
		assert.equal(seen.args[seen.args.indexOf("--model") + 1], "opus");
		assert.equal(seen.args[seen.args.indexOf("--effort") + 1], "xhigh");
		assert.equal(JSON.parse(seen.settings).ultracode, true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
