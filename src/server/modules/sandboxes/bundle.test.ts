import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { type TestContext, test } from "node:test";
import { z } from "zod";
import {
	type BundleFiles,
	buildMachineBundle,
	machineProgram,
} from "./bundle.ts";

const Files: z.ZodType<BundleFiles> = z.object({
	files: z.record(z.string(), z.string()),
});

function filesOf(json: string) {
	return new Map(Object.entries(Files.parse(JSON.parse(json)).files));
}

const specifier =
	/^(?:import|export)\s[^;]*?\bfrom\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)|^import\s+["']([^"']+)["']/gm;
const besideItself =
	/new URL\(\s*["'](\.{1,2}\/[^"']+)["'],\s*import\.meta\.url\s*\)/g;

test("the bundle holds every file its code imports or reads beside itself, and nothing from npm but zod", () => {
	const files = filesOf(buildMachineBundle().filesJson);
	assert.ok(files.has(machineProgram));
	const missing: string[] = [];
	const foreign = new Set<string>();
	for (const [path, text] of files) {
		if (path.startsWith("node_modules/")) continue;
		for (const match of text.matchAll(specifier)) {
			const target = match[1] ?? match[2] ?? match[3] ?? "";
			if (target.startsWith(".")) {
				const resolved = posix.join(posix.dirname(path), target);
				const sameLanguage = posix.extname(target) === posix.extname(path);
				if (!files.has(resolved) || !sameLanguage) {
					missing.push(`${path} imports ${target}`);
				}
			} else if (!target.startsWith("node:") && !/^zod(\/|$)/.test(target)) {
				foreign.add(target);
			}
		}
		for (const match of text.matchAll(besideItself)) {
			const resolved = posix.join(posix.dirname(path), match[1] ?? "");
			if (!files.has(resolved)) missing.push(`${path} reads ${match[1]}`);
		}
	}
	assert.deepEqual(missing, []);
	assert.deepEqual([...foreign], []);
});

function unpackedBundle(t: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pupa-bundle-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const bundle = join(dir, "bundle");
	for (const [path, text] of filesOf(buildMachineBundle().filesJson)) {
		mkdirSync(dirname(join(bundle, path)), { recursive: true });
		writeFileSync(join(bundle, path), text);
	}
	return { dir, bundle };
}

test("the unpacked bundle starts the machine program from an empty directory", (t) => {
	const { dir, bundle } = unpackedBundle(t);
	const empty = join(dir, "empty");
	mkdirSync(empty);

	const plan = execFileSync(
		process.execPath,
		[
			join(bundle, machineProgram),
			"--dry-run",
			"--server",
			"https://pupa.example.com",
			"--exit-when-idle",
			"120",
		],
		{ cwd: empty, env: { PATH: process.env.PATH ?? "", HOME: dir } },
	);

	const parsed = z
		.object({ dryRun: z.literal(true), exitWhenIdleSeconds: z.number() })
		.parse(JSON.parse(plan.toString("utf8")));
	assert.equal(parsed.exitWhenIdleSeconds, 120);
});

const hookCheck = `
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
const [bundle, rootPath] = process.argv.slice(1);
const { createClaudeCodeRunner } = await import(bundle + "/src/runtime/runners/claude-code.js");
const { executionWorkspace } = await import(bundle + "/src/runtime/workspace.js");
const nothing = { denyRead: [], allowRead: [], allowDomains: [], allowEnv: [] };
const run = async ({ args, onLine }) => {
	const settings = JSON.parse(readFileSync(args[args.indexOf("--settings") + 1], "utf8"));
	const [hook] = settings.hooks.PreToolUse[0].hooks;
	const answers = ["/etc/hosts", rootPath + "/note.txt"].map((file_path) => {
		const input = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path } });
		const { status, stdout } = spawnSync(hook.command, hook.args, { input, encoding: "utf8" });
		return { status, decision: stdout && JSON.parse(stdout).hookSpecificOutput.permissionDecision };
	});
	console.log(JSON.stringify(answers));
	onLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok" }));
	return { code: 0, stderr: "" };
};
await createClaudeCodeRunner(nothing, { run })(
	{
		prompt: "Read a file.",
		systemPrompt: "",
		workspace: executionWorkspace({ rootPath }),
		model: "claude-haiku-5-5",
		signal: new AbortController().signal,
	},
	() => {},
);
`;

test("Claude started from the unpacked bundle refuses files outside its workspace", (t) => {
	const { dir, bundle } = unpackedBundle(t);
	const workspace = join(dir, "workspace");
	mkdirSync(workspace);
	const answers = execFileSync(
		process.execPath,
		["--input-type=module", "-e", hookCheck, bundle, workspace],
		{ cwd: dir, env: { PATH: process.env.PATH ?? "", HOME: dir } },
	);
	assert.deepEqual(JSON.parse(answers.toString("utf8")), [
		{ status: 0, decision: "deny" },
		{ status: 0, decision: "" },
	]);
});

test("the bundle's hash is the hash of its text and the same on every build", () => {
	const first = buildMachineBundle();
	const second = buildMachineBundle();
	assert.equal(first.sha256, second.sha256);
	assert.equal(
		first.sha256,
		createHash("sha256").update(first.filesJson).digest("hex"),
	);
});
