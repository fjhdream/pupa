import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
	parseShellEnvironment,
	readLoginShellEnvironment,
	startedFromShell,
} from "./shell-env.ts";

const marker = "__marker__";

test("reads only the variables between the markers", () => {
	const output = [
		"Welcome back!\nPUPA_FAKE_BANNER=not-a-variable\n",
		marker,
		"PUPA_FAKE_TOOLS=/opt/fake/bin:/usr/bin\0",
		"PUPA_FAKE_GREETING=line one\nline two\0",
		"PUPA_FAKE_EQUALS=a=b\0",
		"PUPA_FAKE_EMPTY=\0",
		marker,
		"bye from the logout script\n",
	].join("");

	assert.deepEqual(parseShellEnvironment(output, marker), {
		ok: true,
		env: {
			PUPA_FAKE_TOOLS: "/opt/fake/bin:/usr/bin",
			PUPA_FAKE_GREETING: "line one\nline two",
			PUPA_FAKE_EQUALS: "a=b",
			PUPA_FAKE_EMPTY: "",
		},
	});
});

test("drops the variables that describe the shell itself", () => {
	const output = `${marker}_=/usr/bin/env\0SHLVL=2\0PWD=/fake\0OLDPWD=/fake/old\0PUPA_FAKE_KEPT=yes\0${marker}`;

	assert.deepEqual(parseShellEnvironment(output, marker), {
		ok: true,
		env: { PUPA_FAKE_KEPT: "yes" },
	});
});

test("fails when a marker is missing", () => {
	assert.deepEqual(parseShellEnvironment("PUPA_FAKE=1\0", marker), {
		ok: false,
		reason: "marker-missing",
	});
	assert.deepEqual(parseShellEnvironment(`${marker}PUPA_FAKE=1\0`, marker), {
		ok: false,
		reason: "marker-missing",
	});
});

const scratch = mkdtempSync(join(tmpdir(), "pupa-shell-env-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const fakeShell = (name: string, body: string) => {
	const path = join(scratch, name);
	writeFileSync(path, `#!/bin/sh\n${body}\n`);
	chmodSync(path, 0o755);
	return path;
};

test("runs the shell and reads what its startup files export", async () => {
	const shell = fakeShell(
		"chatty",
		'echo "Last login: today"\nexport PUPA_FAKE_FROM_RC=hello\nexec /bin/sh -c "$2"',
	);

	const result = await readLoginShellEnvironment({ shell });

	assert.equal(result.ok, true);
	assert.equal(result.ok && result.env.PUPA_FAKE_FROM_RC, "hello");
});

test("gives up on a shell that does not finish in time", async () => {
	const shell = fakeShell("stuck", "exec sleep 30");

	assert.deepEqual(await readLoginShellEnvironment({ shell, timeoutMs: 200 }), {
		ok: false,
		reason: "timed-out",
	});
});

test("fails when the shell cannot start", async () => {
	assert.deepEqual(
		await readLoginShellEnvironment({ shell: join(scratch, "missing") }),
		{ ok: false, reason: "spawn-failed" },
	);
});

test("fails when the shell printed the markers and no variable", () => {
	assert.deepEqual(parseShellEnvironment(`banner${marker}${marker}`, marker), {
		ok: false,
		reason: "empty",
	});
});

test("tells a start from a shell apart from a start by the system", () => {
	assert.equal(startedFromShell({ SHLVL: "1", PATH: "/usr/bin" }), true);
	assert.equal(
		startedFromShell({ PATH: "/usr/bin", SHELL: "/bin/zsh" }),
		false,
	);
});
