import assert from "node:assert/strict";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultAntigravityPermissions } from "../../packages/contract/src/permissions.ts";
import { RunnerFailedError } from "../runtime/runner-failure.ts";
import { createAntigravityRunner } from "../runtime/runners/antigravity.ts";
import { executionWorkspace } from "../runtime/workspace.ts";
import { probePrograms } from "./probe.ts";

const agyScript = `#!/bin/sh
if [ "$1" = "--version" ]; then printf '1.5.20\\n'; exit 0; fi
if [ "$1" = "models" ]; then printf 'gemini-4-hydrogen\\tGemini 4 Hydrogen\\n'; exit 0; fi
printf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","response":"from agy"}}'
`;

const missingSentence =
	"这台电脑上找不到 Antigravity CLI（命令 agy），所以 Agent 没有运行。请先安装并登录，然后再 @ 它一次。";

const withPath = async <T>(pathValue: string, body: () => Promise<T>) => {
	const saved = process.env.PATH;
	process.env.PATH = pathValue;
	try {
		return await body();
	} finally {
		if (saved === undefined) delete process.env.PATH;
		else process.env.PATH = saved;
	}
};

const runAgy = async (
	delivery: string,
	pathValue: string,
	pathBase?: string,
) => {
	try {
		const reply = await createAntigravityRunner({
			env: { PATH: pathValue },
			...(pathBase === undefined ? {} : { pathBase }),
		})(
			{
				prompt: "Ship the fix.",
				systemPrompt: "",
				workspace: executionWorkspace({ rootPath: delivery }),
				model: "gemini-4-hydrogen",
				signal: new AbortController().signal,
				permissions: {
					runner: "antigravity",
					...defaultAntigravityPermissions,
				},
				thinking: { runner: "antigravity", effort: null },
			},
			() => {},
		);
		return { kind: "reply" as const, reply: reply.reply };
	} catch (error) {
		if (error instanceof RunnerFailedError) {
			return { kind: "failed" as const, detail: error.failure.detail };
		}
		throw error;
	}
};

test("the Antigravity card and the run agree for an agy in the machine start directory", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pupa-agy-lookup-")));
	const workspaces = join(root, "workspaces");
	const delivery = join(workspaces, "desk");
	mkdirSync(delivery, { recursive: true });
	writeFileSync(join(workspaces, "agy"), agyScript, { mode: 0o755 });
	chmodSync(join(workspaces, "agy"), 0o755);
	try {
		await withPath(":", async () => {
			const programs = await probePrograms(
				new AbortController().signal,
				undefined,
				{
					workspacesRoot: workspaces,
					env: { PATH: ":" },
				},
			);
			assert.equal(programs.antigravity.installed, false);
			assert.equal(programs.antigravity.problem, "missing");
			const machine = await runAgy(delivery, ":", workspaces);
			const desktop = await runAgy(delivery, ":");
			assert.deepEqual(machine, { kind: "failed", detail: missingSentence });
			assert.deepEqual(desktop, { kind: "failed", detail: missingSentence });
		});

		await withPath(".", async () => {
			const programs = await probePrograms(
				new AbortController().signal,
				undefined,
				{
					workspacesRoot: workspaces,
					env: { PATH: "." },
				},
			);
			assert.equal(programs.antigravity.installed, true);
			assert.equal(programs.antigravity.loggedIn, true);
			assert.equal(programs.antigravity.hint, null);
			const machine = await runAgy(delivery, ".", workspaces);
			const desktop = await runAgy(delivery, ".");
			assert.deepEqual(machine, { kind: "reply", reply: "from agy" });
			assert.deepEqual(desktop, { kind: "failed", detail: missingSentence });
		});

		await withPath("~", async () => {
			const programs = await probePrograms(
				new AbortController().signal,
				undefined,
				{
					workspacesRoot: workspaces,
					env: { PATH: "~" },
				},
			);
			assert.equal(programs.antigravity.installed, false);
			assert.equal(programs.antigravity.problem, "missing");
			const machine = await runAgy(delivery, "~", workspaces);
			assert.deepEqual(machine, { kind: "failed", detail: missingSentence });
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
