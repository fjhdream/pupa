import { execFileSync, type StdioOptions, spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	renameSync,
	rmSync,
} from "node:fs";
import { join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bundleInfo, desktopIdentity } from "../src/desktop/identity.ts";

const stockIcon = "electron.icns";
const entitlements = fileURLToPath(
	new URL("./mac-entitlements.plist", import.meta.url),
);
// macOS reports EBADARCH, which Node has no name for.
const wrongArchitecture = -86;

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

function isMachO(path: string) {
	return execFileSync("file", ["-b", path], { encoding: "utf8" }).startsWith(
		"Mach-O",
	);
}

// Lists code before the bundle that holds it. codesign signs a bundle's own
// executable, which has the bundle's name, together with the bundle.
function codeIn(bundle: string, dir = bundle): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			return /\.(app|framework)$/.test(entry.name)
				? [...codeIn(path), path]
				: codeIn(bundle, path);
		}
		return entry.isFile() && entry.name !== parse(bundle).name && isMachO(path)
			? [path]
			: [];
	});
}

// codesign --verify accepts an app whose libraries carry another Team ID, and
// macOS then kills that app at launch.
function startOnce(bundle: string) {
	const { error, signal, status } = spawnSync(
		join(bundle, "Contents", "MacOS", desktopIdentity.executable),
		["-e", "0"],
		{ env: { ELECTRON_RUN_AS_NODE: "1" }, stdio: "inherit" },
	);
	if (error !== undefined) {
		if ("errno" in error && error.errno === wrongArchitecture) {
			process.stderr.write(`Not started, wrong architecture: ${bundle}\n`);
			return;
		}
		throw error;
	}
	if (status !== 0) {
		throw new Error(
			`The signed app does not start (${signal ?? `exit code ${status}`}): ${bundle}`,
		);
	}
}

export const signMacApp = (
	bundle: string,
	identity: string = resolveCodesignIdentity(),
) => {
	const adHoc = identity === "-";
	if (adHoc) {
		run("codesign", ["--force", "--deep", "--sign", identity, bundle]);
	} else {
		for (const path of [...codeIn(bundle), bundle]) {
			run("codesign", [
				"--force",
				"--options",
				"runtime",
				"--timestamp",
				...(path.endsWith(".app") ? ["--entitlements", entitlements] : []),
				"--sign",
				identity,
				path,
			]);
		}
	}
	run("codesign", ["--verify", "--deep", "--strict", bundle]);
	if (!adHoc) startOnce(bundle);
};
