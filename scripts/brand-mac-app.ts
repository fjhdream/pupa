import { execFileSync, type StdioOptions } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { bundleInfo, desktopIdentity } from "../src/desktop/identity.ts";

const stockIcon = "electron.icns";

const run = (
	command: string,
	args: readonly string[],
	stdio: StdioOptions = "inherit",
) => execFileSync(command, args, { stdio });

export const electronAppBundle = (electronExecutable: string) =>
	resolve(electronExecutable, "../../..");

export const electronPackageJson = (electronExecutable: string) =>
	resolve(electronExecutable, "../../../../../package.json");

const writeIcon = (drawing: string, icns: string, scratch: string) => {
	const iconset = join(scratch, "pupa.iconset");
	mkdirSync(iconset, { recursive: true });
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
					drawing,
					"--out",
					join(iconset, `icon_${size}x${size}${suffix}.png`),
				],
				["ignore", "ignore", "inherit"],
			);
		}
	}
	run("iconutil", ["--convert", "icns", "--output", icns, iconset]);
	rmSync(iconset, { recursive: true, force: true });
};

export const copyElectronApp = (electronExecutable: string, bundle: string) => {
	run("ditto", [electronAppBundle(electronExecutable), bundle]);
};

export const brandMacApp = (
	bundle: string,
	options: { version: string; drawing: string; scratch: string },
) => {
	const contents = join(bundle, "Contents");
	const resources = join(contents, "Resources");
	const macOs = join(contents, "MacOS");
	const stockExecutable = join(macOs, "Electron");
	if (existsSync(stockExecutable)) {
		renameSync(stockExecutable, join(macOs, desktopIdentity.executable));
	}
	rmSync(join(resources, stockIcon), { force: true });
	writeIcon(
		options.drawing,
		join(resources, desktopIdentity.iconFile),
		options.scratch,
	);
	const plist = join(contents, "Info.plist");
	for (const [key, value] of Object.entries(bundleInfo(options.version))) {
		run("plutil", ["-replace", key, "-string", value, plist]);
	}
};

export const signMacApp = (bundle: string) => {
	run("codesign", ["--force", "--deep", "--sign", "-", bundle]);
	run("codesign", ["--verify", "--deep", "--strict", bundle]);
};
