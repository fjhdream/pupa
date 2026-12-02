import { execFileSync, type StdioOptions } from "node:child_process";
import { cpSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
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

export const writeMacAppIcon = (
	drawing: string,
	icns: string,
	scratch: string,
) => {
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
	options: {
		version: string;
		drawing: string;
		scratch: string;
		icnsPath?: string;
	},
) => {
	const contents = join(bundle, "Contents");
	const resources = join(contents, "Resources");
	const macOs = join(contents, "MacOS");
	const stockExecutable = join(macOs, "Electron");
	if (existsSync(stockExecutable)) {
		renameSync(stockExecutable, join(macOs, desktopIdentity.executable));
	}
	rmSync(join(resources, stockIcon), { force: true });
	const targetIcon = join(resources, desktopIdentity.iconFile);
	if (options.icnsPath !== undefined) {
		cpSync(options.icnsPath, targetIcon);
	} else {
		writeMacAppIcon(options.drawing, targetIcon, options.scratch);
	}
	const plist = join(contents, "Info.plist");
	for (const [key, value] of Object.entries(bundleInfo(options.version))) {
		run("plutil", ["-replace", key, "-string", value, plist]);
	}
};

export const resolveCodesignIdentity = (
	env: NodeJS.ProcessEnv = process.env,
): string => {
	const configured = env.PUPA_CODESIGN_IDENTITY?.trim() ?? "";
	return configured === "" ? "-" : configured;
};

export const signMacApp = (
	bundle: string,
	identity: string = resolveCodesignIdentity(),
) => {
	run("codesign", ["--force", "--deep", "--sign", identity, bundle]);
	run("codesign", ["--verify", "--deep", "--strict", bundle]);
};
