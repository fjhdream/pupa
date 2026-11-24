import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { tempDir } from "../testing.ts";
import { workspaceScrubber } from "./scrub.ts";

test("the working directory's path becomes . wherever it appears", () => {
	const scrub = workspaceScrubber("/srv/work/proj");

	assert.equal(
		scrub("Edited /srv/work/proj/src/a.ts and /srv/work/proj/README.md."),
		"Edited ./src/a.ts and ./README.md.",
	);
	assert.equal(scrub("cd /srv/work/proj && ls"), "cd . && ls");
	assert.equal(scrub('"/srv/work/proj"'), '"."');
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
