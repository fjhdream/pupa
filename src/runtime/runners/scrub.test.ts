import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { workspaceScrubber } from "./scrub.ts";

const tempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-test-"));
	after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
};

test("the working directory's path becomes . wherever it appears", () => {
	const scrub = workspaceScrubber("/srv/work/proj");

	assert.equal(
		scrub("Edited /srv/work/proj/src/a.ts and /srv/work/proj/README.md."),
		"Edited ./src/a.ts and ./README.md.",
	);
	assert.equal(scrub("cd /srv/work/proj && ls"), "cd . && ls");
	assert.equal(scrub('"/srv/work/proj"'), '"."');
});

test("a parent spelling that resolves through .. does not rewrite sibling paths", () => {
	const scrub = workspaceScrubber(["/srv/..", "/srv/../aa", ""]);
	assert.equal(scrub("/srv/..2"), "/srv/..2");
	assert.equal(scrub("/srv/../aa"), ".");
	assert.equal(scrub("see /etc/passwd"), "see /etc/passwd");
});

test("a root that walks through a symlink and .. still hides the resolved path", () => {
	const root = tempDir();
	const base = join(root, "base");
	mkdirSync(join(base, "private", "child"), { recursive: true });
	mkdirSync(join(base, "private", "workspace"), { recursive: true });
	symlinkSync(join(base, "private", "child"), join(base, "alias"));
	const given = `${base}/alias/../workspace`;
	const real = realpathSync.native(given);
	const scrub = workspaceScrubber(given);
	assert.equal(scrub(`open ${real}/a.ts`), "open ./a.ts");
});

test("a trailing slash or dot segment still hides the canonical workspace path", () => {
	const root = tempDir();
	const work = join(root, "work");
	mkdirSync(work);
	const real = realpathSync(work);
	for (const spelling of [`${work}/`, `${work}/.`]) {
		const scrub = workspaceScrubber(spelling);
		assert.equal(scrub(`open ${real}/a.ts`), "open ./a.ts");
	}
});

test("a sibling whose name starts the same is left alone", () => {
	const scrub = workspaceScrubber("/srv/work/proj");

	for (const text of [
		"/srv/work/proj2/a.ts",
		"/srv/work/proj-old",
		"/srv/work/proj.bak/x",
		"/srv/work",
	]) {
		assert.equal(scrub(text), text);
	}
});

test("both the given and the real spelling of the path are hidden", () => {
	const root = tempDir();
	mkdirSync(join(root, "real"));
	symlinkSync(join(root, "real"), join(root, "link"));
	const given = join(root, "link");
	const real = realpathSync(join(root, "real"));
	const scrub = workspaceScrubber(given);

	assert.equal(scrub(`${given}/a ${real}/b`), "./a ./b");
});

test("multiple roots and their realpaths are all scrubbed longest-first", () => {
	const root = tempDir();
	const mount = join(root, "mount");
	const nested = join(mount, "workspace");
	mkdirSync(nested, { recursive: true });
	symlinkSync(nested, join(root, "link-work"));
	const linked = join(root, "link-work");
	const realNested = realpathSync(nested);
	const realMount = realpathSync(mount);

	const scrub = workspaceScrubber([mount, linked, "", "/srv/host-secret"]);

	assert.equal(
		scrub(
			`read ${linked}/inbox/a.txt and ${realNested}/outbox/b.txt via ${realMount}/c.txt from /srv/host-secret/d`,
		),
		"read ./inbox/a.txt and ./outbox/b.txt via ./c.txt from ./d",
	);
	assert.equal(scrub("/srv/host-secret-2/keep"), "/srv/host-secret-2/keep");
	assert.equal(workspaceScrubber([])("unchanged"), "unchanged");
});
