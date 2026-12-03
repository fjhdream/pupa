import assert from "node:assert/strict";
import {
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
import {
	acceptReportedDirectory,
	directoryReport,
	lookUpDirectory,
} from "./workspace-path.ts";

const dirs: string[] = [];
after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const tempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-workspace-path-"));
	dirs.push(dir);
	return dir;
};

test("an existing directory is its real path, including through a link", () => {
	const root = tempDir();
	mkdirSync(join(root, "repo", "project"), { recursive: true });
	symlinkSync(join(root, "repo"), join(root, "link"));
	const typed = `${root}/link/../repo/project`;
	const real = realpathSync(join(root, "repo", "project"));

	assert.deepEqual(lookUpDirectory(typed), { kind: "directory", path: real });
	assert.deepEqual(directoryReport(typed), { found: true, path: real });
	assert.equal(acceptReportedDirectory(typed), real);
});

test("a missing absolute path is missing, and a report of it is kept", () => {
	const mac = "/Users/carota/Documents/GitHub/pupa";
	assert.equal(lookUpDirectory(mac).kind, "missing");
	assert.deepEqual(directoryReport(mac), { found: false, path: null });
	assert.equal(acceptReportedDirectory(mac), mac);
});

test("a relative path, a file, and a path through a file are not directories", () => {
	const root = tempDir();
	const file = join(root, "notes.txt");
	writeFileSync(file, "x");

	assert.equal(lookUpDirectory("relative/dir").kind, "not-absolute");
	assert.equal(lookUpDirectory(file).kind, "not-directory");
	assert.equal(lookUpDirectory(join(file, "missing")).kind, "not-directory");
	assert.equal(acceptReportedDirectory("relative/dir"), undefined);
	assert.equal(acceptReportedDirectory(file), undefined);
	assert.equal(directoryReport("relative/dir").found, false);
	assert.equal(directoryReport(file).found, false);
});
