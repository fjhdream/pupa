import assert from "node:assert/strict";
import {
	linkSync,
	mkdirSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { tempDir } from "../testing.ts";
import { projectInstructions } from "./project-instructions.ts";

const layout = () => {
	const root = realpathSync(tempDir());
	const workspace = join(root, "work");
	mkdirSync(workspace);
	const secret = join(root, "secret.txt");
	writeFileSync(secret, "the operator's secret");
	return { workspace, secret };
};

test("the working directory's CLAUDE.md becomes the project's instructions", () => {
	const { workspace } = layout();
	assert.equal(projectInstructions(workspace), undefined);

	writeFileSync(join(workspace, "CLAUDE.md"), "\nUse pnpm, never npm.\n");

	assert.equal(
		projectInstructions(workspace),
		"The project's CLAUDE.md, a file in your working directory, says:\n\nUse pnpm, never npm.",
	);
});

test("an empty CLAUDE.md gives no instructions, and a long one is cut", () => {
	const { workspace } = layout();
	writeFileSync(join(workspace, "CLAUDE.md"), " \n");
	assert.equal(projectInstructions(workspace), undefined);

	writeFileSync(join(workspace, "CLAUDE.md"), "x".repeat(200_000));
	assert.equal(
		projectInstructions(workspace)?.endsWith("x".repeat(65_536)),
		true,
	);
	assert.equal(
		projectInstructions(workspace)?.includes("x".repeat(65_537)),
		false,
	);
});

test("a CLAUDE.md that is a link, a second name of another file, or a directory is not read", () => {
	const { workspace, secret } = layout();

	symlinkSync(secret, join(workspace, "CLAUDE.md"));
	assert.equal(projectInstructions(workspace), undefined);

	const linked = layout();
	linkSync(linked.secret, join(linked.workspace, "CLAUDE.md"));
	assert.equal(projectInstructions(linked.workspace), undefined);

	const folder = layout();
	mkdirSync(join(folder.workspace, "CLAUDE.md"));
	assert.equal(projectInstructions(folder.workspace), undefined);
});
