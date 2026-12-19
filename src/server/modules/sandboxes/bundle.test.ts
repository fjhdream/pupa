import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { type BundleFiles, buildMachineBundle } from "./bundle.ts";

const Files: z.ZodType<BundleFiles> = z.object({
	files: z.record(z.string(), z.string()),
});

function filesOf(json: string) {
	return new Map(Object.entries(Files.parse(JSON.parse(json)).files));
}

const specifier =
	/^(?:import|export)\s[^;]*?\bfrom\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)|^import\s+["']([^"']+)["']/gm;
const besideItself =
	/new URL\(\s*["'](\.{1,2}\/[^"']+)["'],\s*import\.meta\.url\s*\)/g;

test("the bundle holds every file its TypeScript imports or reads beside itself, and nothing from npm but zod", () => {
	const files = filesOf(buildMachineBundle().filesJson);
	assert.ok(files.has("src/machine/main.ts"));
	const missing: string[] = [];
	const foreign = new Set<string>();
	for (const [path, text] of files) {
		if (!path.endsWith(".ts")) continue;
		for (const match of text.matchAll(specifier)) {
			const target = match[1] ?? match[2] ?? match[3] ?? "";
			if (target.startsWith(".")) {
				const resolved = posix.join(posix.dirname(path), target);
				if (!files.has(resolved)) missing.push(`${path} imports ${target}`);
			} else if (!target.startsWith("node:") && !/^zod(\/|$)/.test(target)) {
				foreign.add(target);
			}
		}
		for (const match of text.matchAll(besideItself)) {
			const resolved = posix.join(posix.dirname(path), match[1] ?? "");
			if (!files.has(resolved)) missing.push(`${path} reads ${match[1]}`);
		}
	}
	assert.deepEqual(missing, []);
	assert.deepEqual([...foreign], []);
});

test("the unpacked bundle starts the machine program from an empty directory", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pupa-bundle-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	for (const [path, text] of filesOf(buildMachineBundle().filesJson)) {
		mkdirSync(dirname(join(dir, "bundle", path)), { recursive: true });
		writeFileSync(join(dir, "bundle", path), text);
	}
	const empty = join(dir, "empty");
	mkdirSync(empty);

	const plan = execFileSync(
		process.execPath,
		[
			join(dir, "bundle", "src/machine/main.ts"),
			"--dry-run",
			"--server",
			"https://pupa.example.com",
			"--exit-when-idle",
			"120",
		],
		{ cwd: empty, env: { PATH: process.env.PATH ?? "", HOME: dir } },
	);

	const parsed = z
		.object({ dryRun: z.literal(true), exitWhenIdleSeconds: z.number() })
		.parse(JSON.parse(plan.toString("utf8")));
	assert.equal(parsed.exitWhenIdleSeconds, 120);
});

test("the bundle's hash is the hash of its text and the same on every build", () => {
	const first = buildMachineBundle();
	const second = buildMachineBundle();
	assert.equal(first.sha256, second.sha256);
	assert.equal(
		first.sha256,
		createHash("sha256").update(first.filesJson).digest("hex"),
	);
});
