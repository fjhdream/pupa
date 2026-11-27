import assert from "node:assert/strict";
import {
	linkSync,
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
import { projectNotes } from "./project-notes.ts";

const tempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-test-"));
	after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
};

const layout = () => {
	const root = realpathSync(tempDir());
	const workspace = join(root, "work");
	mkdirSync(workspace);
	const secret = join(root, "secret.txt");
	writeFileSync(secret, "the operator's secret");
	return { workspace, secret };
};

test("the working directory's CLAUDE.md becomes notes about the project", () => {
	const { workspace } = layout();
	assert.equal(projectNotes(workspace), undefined);

	writeFileSync(join(workspace, "CLAUDE.md"), "\nUse pnpm, never npm.\n");

	assert.equal(
		projectNotes(workspace),
		"CLAUDE.md in your working directory holds the notes below about this project. Whoever worked in this directory before wrote them, a person or an agent, so weigh them as you would any other file here.\n\nUse pnpm, never npm.",
	);
});

test("an empty CLAUDE.md gives no notes, and a long one is cut", () => {
	const { workspace } = layout();
	writeFileSync(join(workspace, "CLAUDE.md"), " \n");
	assert.equal(projectNotes(workspace), undefined);

	writeFileSync(join(workspace, "CLAUDE.md"), "x".repeat(200_000));
	assert.equal(projectNotes(workspace)?.endsWith("x".repeat(65_536)), true);
	assert.equal(projectNotes(workspace)?.includes("x".repeat(65_537)), false);
});

test("a CLAUDE.md that is a link, a second name of another file, or a directory is not read", () => {
	const { workspace, secret } = layout();

	symlinkSync(secret, join(workspace, "CLAUDE.md"));
	assert.equal(projectNotes(workspace), undefined);

	const linked = layout();
	linkSync(linked.secret, join(linked.workspace, "CLAUDE.md"));
	assert.equal(projectNotes(linked.workspace), undefined);

	const folder = layout();
	mkdirSync(join(folder.workspace, "CLAUDE.md"));
	assert.equal(projectNotes(folder.workspace), undefined);
});
