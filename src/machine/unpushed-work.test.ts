import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { commitFile, createOrigin, git } from "../runtime/git-test-helpers.ts";
import { unpushedWork } from "./unpushed-work.ts";

const dirs: string[] = [];
after(() => {
	for (const dir of dirs) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function tempDir() {
	const dir = mkdtempSync(join(realpathSync(tmpdir()), "pupa-unpushed-"));
	dirs.push(dir);
	return dir;
}

function setUp() {
	const base = tempDir();
	const origin = createOrigin(join(base, "origin"));
	const rootPath = join(base, "ws");
	mkdirSync(join(rootPath, "work"), { recursive: true });
	return {
		base,
		rootPath,
		clone: (path: string) => {
			git(base, "clone", "--quiet", origin, join(rootPath, path));
			return join(rootPath, path);
		},
		unpushed: () => unpushedWork(rootPath, new AbortController().signal),
	};
}

test("a run's commits count until a remote-tracking branch contains them", async () => {
	const { clone, unpushed } = setUp();
	const app = clone("work/app");
	assert.equal(await unpushed(), undefined);

	git(app, "switch", "--quiet", "-c", "feat/retry");
	commitFile(app, "index.ts", "export const version = 2;\n");
	commitFile(app, "retry.ts", "export {};\n");
	assert.deepEqual(await unpushed(), [
		{ path: "work/app", branch: "feat/retry", commits: 2 },
	]);

	git(app, "push", "--quiet", "origin", "feat/retry");
	assert.equal(await unpushed(), undefined);
});

test("worktrees and branches without a remote count, a detached or empty checkout does not", async () => {
	const { base, rootPath, clone, unpushed } = setUp();
	const app = clone("app");
	git(app, "worktree", "add", "--quiet", "-b", "fix", join(rootPath, "tree"));
	commitFile(join(rootPath, "tree"), "fix.ts", "export {};\n");
	const local = createOrigin(join(rootPath, "local"));
	commitFile(local, "more.ts", "export {};\n");
	git(rootPath, "init", "--quiet", "empty");
	const detached = clone("detached");
	git(detached, "checkout", "--quiet", "--detach");
	commitFile(detached, "lost.ts", "export {};\n");
	const outside = createOrigin(join(base, "outside"));
	symlinkSync(outside, join(rootPath, "linked"));

	assert.deepEqual(
		(await unpushed())?.sort((a, b) => (a.path < b.path ? -1 : 1)),
		[
			{ path: "local", branch: "main", commits: 2 },
			{ path: "tree", branch: "fix", commits: 1 },
		],
	);
});

test("a broken repository is not mistaken for the one around it, and hides no other", async () => {
	const { rootPath, clone, unpushed } = setUp();
	const app = clone("app");
	commitFile(app, "index.ts", "export const version = 2;\n");
	mkdirSync(join(app, "broken", ".git"), { recursive: true });
	writeFileSync(join(app, "broken", ".git", "HEAD"), "not a ref");
	mkdirSync(join(rootPath, "gone"));
	writeFileSync(join(rootPath, "gone", ".git"), "gitdir: /nowhere/at/all\n");
	assert.deepEqual(await unpushed(), [
		{ path: "app", branch: "main", commits: 1 },
	]);
});

test("looking at a repository runs no program its config names", async () => {
	const { base, clone, unpushed } = setUp();
	const app = clone("app");
	const marker = join(base, "ran");
	const program = join(base, "program.sh");
	writeFileSync(program, `#!/bin/sh\necho "$0 $*" >> '${marker}'\n`, {
		mode: 0o755,
	});
	commitFile(app, "first.ts", "export {};\n");
	for (const [key, value] of [
		["core.fsmonitor", program],
		["core.sshCommand", program],
		["core.pager", program],
		["pager.rev-list", program],
		["remote.origin.uploadpack", program],
	] as const) {
		git(app, "config", key, value);
	}
	assert.deepEqual(await unpushed(), [
		{ path: "app", branch: "main", commits: 1 },
	]);

	// Git fetches an object a partial clone left out as soon as something reads
	// it, and the config names the program that serves the fetch.
	const tip = git(app, "rev-parse", "HEAD");
	git(app, "config", "core.repositoryformatversion", "1");
	git(app, "config", "extensions.partialClone", "origin");
	git(app, "config", "remote.origin.promisor", "true");
	rmSync(join(app, ".git", "objects", tip.slice(0, 2), tip.slice(2)));
	assert.equal(await unpushed(), undefined);
	assert.equal(existsSync(marker), false);

	// The trap is real: plain Git springs it.
	assert.throws(() => git(app, "rev-list", "--count", "HEAD"));
	assert.equal(existsSync(marker), true);
});

test("a long history that was never pushed counts to 1000, and ten repositories are looked at", async () => {
	const { rootPath, unpushed } = setUp();
	const commits = Array.from(
		{ length: 1_001 },
		(_, index) =>
			`commit refs/heads/main\ncommitter T <t@pupa.invalid> ${1_700_000_000 + index} +0000\ndata 1\nx\n`,
	).join("");
	const first = join(rootPath, "a00");
	git(rootPath, "init", "--quiet", "--initial-branch=main", first);
	writeFileSync(join(rootPath, "history"), commits);
	git(first, "-c", "alias.load=!git fast-import --quiet < ../history", "load");
	for (let index = 1; index <= 10; index += 1) {
		createOrigin(join(rootPath, `a${String(index).padStart(2, "0")}`));
	}
	const found = await unpushed();
	assert.equal(found?.length, 10);
	assert.equal(found?.find(({ path }) => path === "a00")?.commits, 1_000);
});

test("a stopped run waits for nothing", async () => {
	const { rootPath, clone } = setUp();
	commitFile(clone("app"), "index.ts", "export {};\n");
	assert.equal(await unpushedWork(rootPath, AbortSignal.abort()), undefined);
});
