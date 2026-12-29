import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { removeStagedImages, stageImageFiles } from "./staged-images.ts";

function image(id: string) {
	return {
		id,
		name: "screen.png",
		mediaType: "image/png" as const,
		bytes: new Uint8Array([1, 2, 3]),
	};
}

test("a file that cannot be staged leaves nothing behind", () => {
	const before = process.env.TMPDIR;
	const parent = mkdtempSync(join(tmpdir(), "pupa-staged-"));
	process.env.TMPDIR = parent;
	try {
		const staged = stageImageFiles([image("one")]);
		assert.equal(readdirSync(parent).length, 1);
		removeStagedImages(staged?.dir);

		assert.throws(() => stageImageFiles([image("one"), image("no/such")]), {
			code: "ENOENT",
		});
		assert.deepEqual(readdirSync(parent), []);
	} finally {
		if (before === undefined) {
			delete process.env.TMPDIR;
		} else {
			process.env.TMPDIR = before;
		}
		rmSync(parent, { recursive: true, force: true });
	}
});
