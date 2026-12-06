import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { moveFiles } from "./move-files.ts";
import { checkMoveOnly } from "./move-only-check.ts";

let root = "";

const run = (...args: string[]) =>
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
		cwd: root,
		encoding: "utf8",
	});

const write = (path: string, text: string) => {
	mkdirSync(join(root, dirname(path)), { recursive: true });
	writeFileSync(join(root, path), text);
};

const read = (path: string) => readFileSync(join(root, path), "utf8");

const images = "src/server/images.ts";
const moved = "src/server/modules/images/images.ts";

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "move-files-"));
	run("init", "-q");
	write(
		images,
		'export const a = 1;\nexport type T = string;\nexport const data = new URL("./data/", import.meta.url);\n',
	);
	write("src/server/data/seed.txt", "seed\n");
	write(
		"src/server/app.ts",
		'import { a, type T } from "./images.ts";\n\nexport const b: T = String(a);\n',
	);
	write(
		"src/server/app.test.ts",
		'import { a } from "./images.ts";\n\nvoid a;\n',
	);
	write("docs/notes.md", "Images live in src/server/images.ts.\n");
	run("add", "-A");
	run("commit", "-qm", "base");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

test("a move rewrites every reference and passes the move-only check", () => {
	assert.deepEqual(moveFiles(root, [[images, moved]]).problems, []);

	assert.match(
		read("src/server/app.ts"),
		/from "\.\/modules\/images\/index\.ts"/,
	);
	assert.equal(
		read("src/server/modules/images/index.ts"),
		'export { a } from "./images.ts";\nexport type { T } from "./images.ts";\n',
	);
	assert.match(
		read("src/server/app.test.ts"),
		/from "\.\/modules\/images\/images\.ts"/,
	);
	assert.match(read(moved), /new URL\("\.\.\/\.\.\/data\/"/);
	assert.equal(read("docs/notes.md"), `Images live in ${moved}.\n`);
	assert.deepEqual(checkMoveOnly(root, "HEAD").problems, []);
});

test("running the move again changes nothing", () => {
	moveFiles(root, [[images, moved]]);
	const once = run("diff", "HEAD");
	assert.deepEqual(moveFiles(root, [[images, moved]]).problems, []);
	assert.equal(run("diff", "HEAD"), once);
});

test("a second move into a module adds its names to the existing index", () => {
	moveFiles(root, [[images, moved]]);
	write("src/server/thumbs.ts", "export const thumb = 1;\n");
	write(
		"src/server/app.ts",
		`${read("src/server/app.ts")}import { thumb } from "./thumbs.ts";\nvoid thumb;\n`,
	);
	run("add", "-A");
	run("commit", "-qm", "images moved");
	const thumbs = "src/server/modules/images/thumbs.ts";
	assert.deepEqual(
		moveFiles(root, [["src/server/thumbs.ts", thumbs]]).problems,
		[],
	);
	assert.equal(
		read("src/server/modules/images/index.ts"),
		'export { a } from "./images.ts";\nexport type { T } from "./images.ts";\nexport { thumb } from "./thumbs.ts";\n',
	);
	assert.deepEqual(checkMoveOnly(root, "HEAD").problems, []);
});

test("the move-only check accepts a change to types alone", () => {
	write(
		"src/server/app.ts",
		read("src/server/app.ts").replace("b: T", "b: string"),
	);
	assert.deepEqual(checkMoveOnly(root, "HEAD").problems, []);
});

test("the move-only check catches a changed line of code", () => {
	moveFiles(root, [[images, moved]]);
	write(moved, read(moved).replace("a = 1", "a = 2"));
	const [problem] = checkMoveOnly(root, "HEAD").problems;
	assert.match(
		problem ?? "",
		/src\/server\/modules\/images\/images\.ts: code changed/,
	);
});

test("the move-only check catches an import that now names another file", () => {
	moveFiles(root, [[images, moved]]);
	write("src/server/other.ts", "export const a = 1;\n");
	run("add", "src/server/other.ts");
	write(
		"src/server/app.test.ts",
		'import { a } from "./other.ts";\n\nvoid a;\n',
	);
	const problems = checkMoveOnly(root, "HEAD").problems.join("\n");
	assert.match(problems, /src\/server\/app\.test\.ts: imports changed/);
	assert.match(problems, /src\/server\/other\.ts: added/);
});

test("a moved file whose relative path names nothing tracked stops the move", () => {
	write(
		images,
		'export const web = new URL("../../dist/web", import.meta.url);\n',
	);
	run("commit", "-qam", "untracked target");
	const { problems } = moveFiles(root, [[images, moved]]);
	assert.deepEqual(problems, [
		`${images}: ../../dist/web names no tracked path`,
	]);
	assert.equal(read(images).includes("../../dist/web"), true);
});
