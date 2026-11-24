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
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const root = fileURLToPath(new URL("..", import.meta.url));
const outDir = join(root, "dist", "desktop");
const target = join(outDir, "Pupa.app");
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

const payloadFolders = ["src/desktop", "src/server", "src/shared", "dist/web"];

const writePayload = (dir: string) => {
	for (const file of ["package.json", "pnpm-lock.yaml"]) {
		cpSync(join(root, file), join(dir, file));
	}
	for (const folder of payloadFolders) {
		cpSync(join(root, folder), join(dir, folder), {
			recursive: true,
			filter: (source) => !source.endsWith(".test.ts"),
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
};

const writeIcon = (icns: string) => {
	const drawing = readFileSync(join(root, "src/web/public/icon.svg"), "utf8");
	const padded = join(work, "icon.svg");
	writeFileSync(
		padded,
		`<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">${drawing
			.trim()
			.replace(
				"<svg ",
				'<svg x="100" y="100" width="824" height="824" ',
			)}</svg>`,
	);
	const iconset = join(work, "pupa.iconset");
	mkdirSync(iconset);
	for (const size of [16, 32, 128, 256, 512]) {
		for (const [scale, suffix] of [
			[1, ""],
			[2, "@2x"],
		] as const) {
			const pixels = String(size * scale);
			run(
				"sips",
				[
					"-s",
					"format",
					"png",
					"-z",
					pixels,
					pixels,
					padded,
					"--out",
					join(iconset, `icon_${size}x${size}${suffix}.png`),
				],
				{ stdio: ["ignore", "ignore", "inherit"] },
			);
		}
	}
	run("iconutil", ["--convert", "icns", "--output", icns, iconset]);
};

const writeInfo = (plist: string, version: string) => {
	const strings = {
		CFBundleName: "Pupa",
		CFBundleDisplayName: "Pupa",
		CFBundleIdentifier: "com.github.h-ai-data.pupa",
		CFBundleExecutable: "Pupa",
		CFBundleShortVersionString: version,
		CFBundleVersion: version,
		CFBundleIconFile: "pupa.icns",
	};
	for (const [key, value] of Object.entries(strings)) {
		run("plutil", ["-replace", key, "-string", value, plist]);
	}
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
const bundle = join(work, "Pupa.app");
const contents = join(bundle, "Contents");
const resources = join(contents, "Resources");
run("ditto", [resolve(electronBinary, "../../.."), bundle]);
renameSync(
	join(contents, "MacOS", "Electron"),
	join(contents, "MacOS", "Pupa"),
);
rmSync(join(resources, "default_app.asar"));
rmSync(join(resources, "electron.icns"));
writePayload(join(resources, "app"));
writeIcon(join(resources, "pupa.icns"));
writeInfo(join(contents, "Info.plist"), version);
run("codesign", ["--force", "--deep", "--sign", "-", bundle]);
run("codesign", ["--verify", "--deep", "--strict", bundle]);
rmSync(target, { recursive: true, force: true });
renameSync(bundle, target);
utimesSync(target, new Date(), new Date());
rmSync(work, { recursive: true, force: true });
process.stdout.write(`${target}\n`);
