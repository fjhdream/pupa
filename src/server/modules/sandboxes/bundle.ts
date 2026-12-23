import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { closureOf } from "../../../runtime/import-closure.ts";

export interface BundleFiles {
	files: Record<string, string>;
}

export interface MachineBundle {
	sha256: string;
	filesJson: string;
}

const root = fileURLToPath(new URL("../../../../", import.meta.url));
export const machineProgram = "src/machine/main.js";
const programSource = "src/machine/main.ts";
const copiedAtRunTime = "src/runtime/runners/confine-hook.ts";
const zodEsmFile = /(?:^|\/)package\.json$|\.js$/;
const RootPackage = z.object({ version: z.string() });

// Only whole statements at the start of a line match, because claude-code.ts
// also holds import paths in strings and those must keep naming the .ts files.
const relativeImport =
	/^((?:import|export)\s(?:[\w\s,*{}$]*\bfrom\s+)?"\.{1,2}\/[^"]+)\.ts"/gm;

function compiled(source: string): string {
	return stripTypeScriptTypes(source).replace(relativeImport, '$1.js"');
}

function filesUnder(dir: string): string[] {
	return readdirSync(dir, { recursive: true, encoding: "utf8" })
		.filter((path) => statSync(join(dir, path)).isFile())
		.map((path) => path.split(sep).join("/"));
}

export function buildMachineBundle(): MachineBundle {
	const files = new Map<string, string>();
	for (const path of closureOf(root, programSource)) {
		const source = readFileSync(join(root, path), "utf8");
		files.set(path.replace(/\.ts$/, ".js"), compiled(source));
	}
	for (const path of closureOf(root, copiedAtRunTime)) {
		files.set(path, readFileSync(join(root, path), "utf8"));
	}
	const zod = dirname(
		createRequire(import.meta.url).resolve("zod/package.json"),
	);
	for (const path of filesUnder(zod).filter((path) => zodEsmFile.test(path))) {
		files.set(
			`node_modules/zod/${path}`,
			readFileSync(join(zod, path), "utf8"),
		);
	}
	const { version } = RootPackage.parse(
		JSON.parse(readFileSync(join(root, "package.json"), "utf8")),
	);
	files.set("package.json", JSON.stringify({ type: "module", version }));
	const sorted = [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	const bundled: BundleFiles = { files: Object.fromEntries(sorted) };
	const filesJson = JSON.stringify(bundled);
	return {
		sha256: createHash("sha256").update(filesJson).digest("hex"),
		filesJson,
	};
}

let built: Promise<MachineBundle> | undefined;

export function machineBundle(): Promise<MachineBundle> {
	built ??= Promise.resolve().then(buildMachineBundle);
	return built;
}
