import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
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
const programEntry = "src/machine/main.ts";
const copiedAtRunTime = ["src/runtime/runners/confine-hook.ts"];
const zodEsmFile = /(?:^|\/)package\.json$|\.js$/;
const RootPackage = z.object({ version: z.string() });

function filesUnder(dir: string): string[] {
	return readdirSync(dir, { recursive: true, encoding: "utf8" })
		.filter((path) => statSync(join(dir, path)).isFile())
		.map((path) => path.split(sep).join("/"));
}

export function buildMachineBundle(): MachineBundle {
	const files = new Map<string, string>();
	for (const entry of [programEntry, ...copiedAtRunTime]) {
		for (const path of closureOf(root, entry)) {
			files.set(path, readFileSync(join(root, path), "utf8"));
		}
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
