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

const pictures = "src/server/pictures.ts";
const moved = "src/server/modules/pictures/pictures.ts";

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "move-files-"));
	run("init", "-q");
	write(
		pictures,
		'export const a = 1;\nexport type T = string;\nexport const data = new URL("./data/", import.meta.url);\n',
	);
	write("src/server/data/seed.txt", "seed\n");
	write(
		"src/server/app.ts",
		'import { a, type T } from "./pictures.ts";\n\nexport const b: T = String(a);\n',
	);
	write(
		"src/server/app.test.ts",
		'import { a } from "./pictures.ts";\n\nvoid a;\n',
	);
	write("docs/notes.md", "Pictures live in src/server/pictures.ts.\n");
	run("add", "-A");
	run("commit", "-qm", "base");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

test("a move rewrites every reference and passes the move-only check", () => {
	assert.deepEqual(moveFiles(root, [[pictures, moved]]).problems, []);

	assert.match(
		read("src/server/app.ts"),
		/from "\.\/modules\/pictures\/index\.ts"/,
	);
	assert.equal(
		read("src/server/modules/pictures/index.ts"),
		'export { a } from "./pictures.ts";\nexport type { T } from "./pictures.ts";\n',
	);
	assert.match(
		read("src/server/app.test.ts"),
		/from "\.\/modules\/pictures\/pictures\.ts"/,
	);
	assert.match(read(moved), /new URL\("\.\.\/\.\.\/data\/"/);
	assert.equal(read("docs/notes.md"), `Pictures live in ${moved}.\n`);
	assert.deepEqual(checkMoveOnly(root, "HEAD").problems, []);
});

test("running the move again changes nothing", () => {
	moveFiles(root, [[pictures, moved]]);
	const once = run("diff", "HEAD");
	assert.deepEqual(moveFiles(root, [[pictures, moved]]).problems, []);
	assert.equal(run("diff", "HEAD"), once);
});

test("a second move into a module adds its names to the existing index", () => {
	moveFiles(root, [[pictures, moved]]);
	write("src/server/thumbs.ts", "export const thumb = 1;\n");
	write(
		"src/server/app.ts",
		`${read("src/server/app.ts")}import { thumb } from "./thumbs.ts";\nvoid thumb;\n`,
	);
	run("add", "-A");
	run("commit", "-qm", "pictures moved");
	const thumbs = "src/server/modules/pictures/thumbs.ts";
	assert.deepEqual(
		moveFiles(root, [["src/server/thumbs.ts", thumbs]]).problems,
		[],
	);
	assert.equal(
		read("src/server/modules/pictures/index.ts"),
		'export { a } from "./pictures.ts";\nexport type { T } from "./pictures.ts";\nexport { thumb } from "./thumbs.ts";\n',
	);
	assert.deepEqual(checkMoveOnly(root, "HEAD").problems, []);
});

test("moving a file that already imports a module's index leaves the index alone", () => {
	moveFiles(root, [[pictures, moved]]);
	run("add", "-A");
	run("commit", "-qm", "pictures moved");
	const index = read("src/server/modules/pictures/index.ts");
	const app = "src/server/modules/app/app.ts";
	assert.deepEqual(moveFiles(root, [["src/server/app.ts", app]]).problems, []);
	assert.match(read(app), /from "\.\.\/pictures\/index\.ts"/);
	assert.equal(read("src/server/modules/pictures/index.ts"), index);
	assert.deepEqual(checkMoveOnly(root, "HEAD").problems, []);
});

test("the move-only check accepts a Markdown table re-padded around a longer path", () => {
	write(
		"docs/table.md",
		"| file | note |\n| ---- | ---- |\n| src/server/pictures.ts | x |\n",
	);
	run("add", "-A");
	run("commit", "-qm", "table");
	moveFiles(root, [[pictures, moved]]);
	write(
		"docs/table.md",
		`| file${" ".repeat(35)} | note |\n| ${"-".repeat(39)} | ---- |\n| ${moved} | x    |\n`,
	);
	assert.deepEqual(checkMoveOnly(root, "HEAD").problems, []);
});

test("the move-only check accepts a call the formatter wrapped after a move", () => {
	write(
		"src/server/app.ts",
		read("src/server/app.ts").replace("String(a)", "String(\n\ta,\n)"),
	);
	assert.deepEqual(checkMoveOnly(root, "HEAD").problems, []);
});

test("the move-only check accepts an added file of types alone", () => {
	write(
		"src/server/port.ts",
		'import type { T } from "./pictures.ts";\n\n// A port.\nexport type Port = Pick<{ t: T }, "t">;\n',
	);
	run("add", "src/server/port.ts");
	assert.deepEqual(checkMoveOnly(root, "HEAD").problems, []);
	write(
		"src/server/port.ts",
		`${read("src/server/port.ts")}export const x = 1;\n`,
	);
	assert.match(
		checkMoveOnly(root, "HEAD").problems.join("\n"),
		/port\.ts: added/,
	);
});

test("the move-only check accepts a change to types alone", () => {
	write(
		"src/server/app.ts",
		read("src/server/app.ts").replace("b: T", "b: string"),
	);
	assert.deepEqual(checkMoveOnly(root, "HEAD").problems, []);
});

test("the move-only check catches whitespace changes inside strings, templates, and regexes", () => {
	write(
		"src/server/literals.ts",
		[
			'export const message = "hello world !";',
			"export const single = 'a  b';",
			`export const tpl = \`line 1\n  line 2 \${String(1)}\`;`,
			"export const pattern = /a  b/g;",
			"",
		].join("\n"),
	);
	run("add", "src/server/literals.ts");
	run("commit", "-qm", "literals");

	write(
		"src/server/literals.ts",
		read("src/server/literals.ts").replace("String(1)", "String(\n\t1,\n)"),
	);
	assert.deepEqual(checkMoveOnly(root, "HEAD").problems, []);

	for (const [from, to] of [
		['"hello world !"', '"hello world!"'],
		["'a  b'", "'a b'"],
		["  line 2", " line 2"],
		["/a  b/g", "/a b/g"],
	] as const) {
		run("checkout", "--", "src/server/literals.ts");
		write(
			"src/server/literals.ts",
			read("src/server/literals.ts").replace(from, to),
		);
		const [problem] = checkMoveOnly(root, "HEAD").problems;
		assert.match(problem ?? "", /src\/server\/literals\.ts: code changed/);
	}
});

test("the move-only check catches a changed line of code", () => {
	moveFiles(root, [[pictures, moved]]);
	write(moved, read(moved).replace("a = 1", "a = 2"));
	const [problem] = checkMoveOnly(root, "HEAD").problems;
	assert.match(
		problem ?? "",
		/src\/server\/modules\/pictures\/pictures\.ts: code changed/,
	);
});

test("the move-only check catches an import that now names another file", () => {
	moveFiles(root, [[pictures, moved]]);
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
		pictures,
		'export const web = new URL("../../dist/web", import.meta.url);\n',
	);
	run("commit", "-qam", "untracked target");
	const { problems } = moveFiles(root, [[pictures, moved]]);
	assert.deepEqual(problems, [
		`${pictures}: ../../dist/web names no tracked path`,
	]);
	assert.equal(read(pictures).includes("../../dist/web"), true);
});
