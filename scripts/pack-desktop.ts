import { execFileSync, type StdioOptions } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { desktopIdentity } from "../src/desktop/identity.ts";
import { brandMacApp, electronAppBundle, signMacApp } from "./brand-mac-app.ts";
import {
	payloadFolders,
	payloadWorkspace,
	withoutImporter,
} from "./desktop-payload.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const outDir = join(root, "dist", "desktop");
const target = join(outDir, `${desktopIdentity.productName}.app`);
const work = join(outDir, ".pack");

const fail = (message: string): never => {
	process.stderr.write(`${message}\n`);
	process.exit(1);
};

const run = (
	command: string,
	args: readonly string[],
	{
		cwd = root,
		stdio = "inherit",
	}: { cwd?: string; stdio?: StdioOptions } = {},
) => execFileSync(command, args, { cwd, stdio });

const writePayload = (dir: string) => {
	cpSync(join(root, "package.json"), join(dir, "package.json"));
	writeFileSync(join(dir, "pnpm-workspace.yaml"), payloadWorkspace);
	writeFileSync(
		join(dir, "pnpm-lock.yaml"),
		withoutImporter(readFileSync(join(root, "pnpm-lock.yaml"), "utf8"), "web"),
	);
	for (const folder of payloadFolders) {
		cpSync(join(root, folder), join(dir, folder), {
			recursive: true,
			// A package folder brings its development node_modules, whose links
			// point into this checkout. The payload installs its own.
			filter: (source) =>
				!source.endsWith(".test.ts") && basename(source) !== "node_modules",
		});
	}
	run(
		"pnpm",
		[
			"install",
			"--prod",
			"--frozen-lockfile",
			"--prefer-offline",
			"--node-linker=hoisted",
			"--ignore-scripts",
		],
		{ cwd: dir },
	);
	// The skipped install scripts include the Postgres build's library links.
	// Make them now, before signing, so the app never writes into itself.
	run("node", [
		join(
			dir,
			"node_modules/@embedded-postgres",
			`darwin-${process.arch}`,
			"scripts/hydrate-symlinks.js",
		),
	]);
};

const dropAsarIntegrity = (plist: string) => {
	run("plutil", ["-remove", "ElectronAsarIntegrity", plist]);
};

if (process.platform !== "darwin") fail("Packing the desktop app needs macOS.");
if (!existsSync(join(root, "dist/web/index.html"))) {
	fail("dist/web is missing. Run `pnpm app:pack`, which builds it first.");
}
const { version } = z
	.object({ version: z.string().min(1) })
	.parse(JSON.parse(readFileSync(join(root, "package.json"), "utf8")));
const electronBinary = z
	.string()
	.parse(createRequire(import.meta.url)("electron"));

rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
const bundle = join(work, `${desktopIdentity.productName}.app`);
const contents = join(bundle, "Contents");
const resources = join(contents, "Resources");
run("ditto", [electronAppBundle(electronBinary), bundle]);
brandMacApp(bundle, {
	version,
	drawing: join(root, desktopIdentity.iconDrawing),
	scratch: join(work, "icon"),
});
rmSync(join(resources, "default_app.asar"));
dropAsarIntegrity(join(contents, "Info.plist"));
writePayload(join(resources, "app"));
signMacApp(bundle);
rmSync(target, { recursive: true, force: true });
renameSync(bundle, target);
utimesSync(target, new Date(), new Date());
rmSync(work, { recursive: true, force: true });
process.stdout.write(`${target}\n`);
