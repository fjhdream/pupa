import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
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
import type { AgentRunner } from "../runtime/runner.ts";
import { RunnerFailedError } from "../runtime/runner-failure.ts";
import { createAntigravityRunner } from "../runtime/runners/antigravity.ts";
import { runnersForThisComputer } from "../runtime/runners/this-computer.ts";
import { executionWorkspace } from "../runtime/workspace.ts";
import { probePrograms } from "./probe.ts";

const agyScript = `#!/bin/sh
if [ "$1" = "--version" ]; then printf '1.5.20\\n'; exit 0; fi
if [ "$1" = "models" ]; then printf 'gemini-4-hydrogen\\tGemini 4 Hydrogen\\n'; exit 0; fi
printf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","response":"from agy"}}'
`;

const missingSentence =
	"这台电脑上找不到 Antigravity CLI（命令 agy），所以 Agent 没有运行。请先安装并登录，然后再 @ 它一次。";

const thisComputer = {
	denyRead: [],
	allowRead: [],
	allowDomains: [],
	allowEnv: [],
};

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

const outcomeOf = async (runner: AgentRunner, delivery: string) => {
	try {
		const reply = await runner(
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

const computerRunner = (workspaces: string): AgentRunner => {
	const runner = runnersForThisComputer(thisComputer, workspaces).antigravity;
	if (runner === undefined) {
		throw new Error("this computer has no Antigravity runner");
	}
	return runner;
};

test("the Antigravity card and the run agree for an agy in the machine start directory", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pupa-agy-lookup-")));
	const workspaces = join(root, "workspaces");
	const delivery = join(workspaces, "desk");
	mkdirSync(delivery, { recursive: true });
	writeFileSync(join(workspaces, "agy"), agyScript, { mode: 0o755 });
	chmodSync(join(workspaces, "agy"), 0o755);
	const missed = { kind: "failed" as const, detail: missingSentence };
	const replied = { kind: "reply" as const, reply: "from agy" };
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
			assert.deepEqual(
				await outcomeOf(
					createAntigravityRunner({ env: { PATH: ":" }, pathBase: workspaces }),
					delivery,
				),
				missed,
			);
			assert.deepEqual(
				await outcomeOf(computerRunner(workspaces), delivery),
				missed,
			);
			assert.deepEqual(
				await outcomeOf(
					createAntigravityRunner({ env: { PATH: ":" } }),
					delivery,
				),
				missed,
			);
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
			assert.deepEqual(
				await outcomeOf(
					createAntigravityRunner({ env: { PATH: "." }, pathBase: workspaces }),
					delivery,
				),
				replied,
			);
			assert.deepEqual(
				await outcomeOf(computerRunner(workspaces), delivery),
				replied,
			);
			assert.deepEqual(
				await outcomeOf(
					createAntigravityRunner({ env: { PATH: "." } }),
					delivery,
				),
				missed,
			);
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
			assert.deepEqual(
				await outcomeOf(
					createAntigravityRunner({ env: { PATH: "~" }, pathBase: workspaces }),
					delivery,
				),
				missed,
			);
			assert.deepEqual(
				await outcomeOf(computerRunner(workspaces), delivery),
				missed,
			);
		});

		const savedHome = process.env.HOME;
		const confine = join(root, ".pupa", "confine-runtime");
		const marker = join(root, "agy-ran");
		mkdirSync(confine, { recursive: true });
		writeFileSync(
			join(confine, "agy"),
			'#!/bin/sh\nprintf x > "$PUPA_AGY_RAN"\n',
			{ mode: 0o755 },
		);
		chmodSync(join(confine, "agy"), 0o755);
		process.env.HOME = root;
		process.env.PUPA_AGY_RAN = marker;
		try {
			const programs = await probePrograms(
				new AbortController().signal,
				undefined,
				{
					workspacesRoot: workspaces,
					env: { PATH: confine, HOME: root, PUPA_AGY_RAN: marker },
				},
			);
			assert.equal(programs.antigravity.installed, false);
			assert.equal(programs.antigravity.problem, "inside-workspace");
			const blocked = await outcomeOf(
				createAntigravityRunner({
					env: { PATH: confine, HOME: root, PUPA_AGY_RAN: marker },
					pathBase: workspaces,
				}),
				delivery,
			);
			assert.equal(blocked.kind, "failed");
			if (blocked.kind === "failed") {
				assert.match(blocked.detail, /工作目录或 Agent 的临时目录/);
				assert.equal(blocked.detail.includes(missingSentence), false);
			}
			assert.equal(existsSync(marker), false);
		} finally {
			if (savedHome === undefined) delete process.env.HOME;
			else process.env.HOME = savedHome;
			delete process.env.PUPA_AGY_RAN;
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
