import { execFileSync, type StdioOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	cpSync,
	createReadStream,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { desktopIdentity } from "../src/desktop/identity.ts";
import {
	CompleteReleaseManifest,
	normalizeReleaseVersion,
	ReleaseArch,
	type ReleaseAsset,
	ReleaseManifest,
	type ReleaseTarget,
	releaseArches,
	releaseArchiveName,
	releaseManifestName,
} from "../src/desktop/release.ts";
import {
	brandMacApp,
	electronAppBundle,
	resolveCodesignIdentity,
	signMacApp,
	writeMacAppIcon,
} from "./brand-mac-app.ts";
import {
	payloadFolders,
	payloadWorkspace,
	withoutImporter,
} from "./desktop-payload.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

export type PackPlan =
	| {
			readonly mode: "bundle";
			readonly version: string;
			readonly arch: ReleaseArch;
			readonly outDir: string;
	  }
	| {
			readonly mode: "release";
			readonly version: string;
			readonly arches: readonly ReleaseArch[];
			readonly outDir: string;
	  };

export type ParsedPackArgs =
	| { readonly kind: "help" }
	| { readonly kind: "error"; readonly message: string }
	| { readonly kind: "plan"; readonly plan: PackPlan };

export const packUsage = [
	"Usage: node scripts/pack-desktop.ts [--release] [--version <tag-or-semver>] [--arch arm64|x64] [--out-dir <dir>]",
	"",
	"Without --release, builds dist/desktop/Pupa.app for the current Mac architecture.",
	"With --release, builds zip archive(s) and pupa-release.json in dist/release/.",
].join("\n");

export const parsePackArgs = (
	argv: readonly string[],
	{
		defaultVersion,
		hostArch = process.arch,
		repoRoot = root,
	}: {
		defaultVersion: string;
		hostArch?: string;
		repoRoot?: string;
	},
): ParsedPackArgs => {
	let release = false;
	let rawVersion: string | undefined;
	let customOutDir: string | undefined;
	const requestedArches: ReleaseArch[] = [];

	const takeValue = (
		inlineValue: string | undefined,
		nextArg: string | undefined,
	): { value: string; consumedNext: boolean } | undefined => {
		if (inlineValue !== undefined) {
			return inlineValue === ""
				? undefined
				: { value: inlineValue, consumedNext: false };
		}
		if (nextArg === undefined || nextArg.startsWith("-")) return undefined;
		return { value: nextArg, consumedNext: true };
	};

	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === undefined) continue;
		if (arg === "--help" || arg === "-h") return { kind: "help" };
		if (arg === "--release") {
			release = true;
			continue;
		}
		if (arg === "--version" || arg.startsWith("--version=")) {
			const inline = arg.startsWith("--version=")
				? arg.slice("--version=".length)
				: undefined;
			const taken = takeValue(inline, argv[index + 1]);
			if (taken === undefined) {
				return { kind: "error", message: "Pass a version after --version." };
			}
			if (taken.consumedNext) index += 1;
			rawVersion = taken.value;
			continue;
		}
		if (arg === "--arch" || arg.startsWith("--arch=")) {
			const inline = arg.startsWith("--arch=")
				? arg.slice("--arch=".length)
				: undefined;
			const taken = takeValue(inline, argv[index + 1]);
			if (taken === undefined) {
				return { kind: "error", message: "Pass arm64 or x64 after --arch." };
			}
			if (taken.consumedNext) index += 1;
			const parsedArch = ReleaseArch.safeParse(taken.value);
			if (!parsedArch.success) {
				return {
					kind: "error",
					message: `Unsupported architecture ${taken.value}. Expected arm64 or x64.`,
				};
			}
			if (!requestedArches.includes(parsedArch.data)) {
				requestedArches.push(parsedArch.data);
			}
			continue;
		}
		if (arg === "--out-dir" || arg.startsWith("--out-dir=")) {
			const inline = arg.startsWith("--out-dir=")
				? arg.slice("--out-dir=".length)
				: undefined;
			const taken = takeValue(inline, argv[index + 1]);
			if (taken === undefined) {
				return {
					kind: "error",
					message: "Pass a directory path after --out-dir.",
				};
			}
			if (taken.consumedNext) index += 1;
			customOutDir = resolve(repoRoot, taken.value);
			continue;
		}
		return { kind: "error", message: `Unknown argument: ${arg}` };
	}

	const version = normalizeReleaseVersion(rawVersion ?? defaultVersion);
	if (version === undefined) {
		return {
			kind: "error",
			message: `Invalid SemVer version: ${rawVersion ?? defaultVersion}`,
		};
	}

	if (release) {
		const arches =
			requestedArches.length > 0 ? requestedArches : [...releaseArches];
		return {
			kind: "plan",
			plan: {
				mode: "release",
				version,
				arches,
				outDir: customOutDir ?? join(repoRoot, "dist", "release"),
			},
		};
	}

	if (requestedArches.length > 1) {
		return {
			kind: "error",
			message: "Multiple --arch flags require --release.",
		};
	}
	const singleArch =
		requestedArches[0] !== undefined
			? ReleaseArch.safeParse(requestedArches[0])
			: ReleaseArch.safeParse(hostArch);
	if (!singleArch.success) {
		return {
			kind: "error",
			message: `Unsupported host architecture ${hostArch}. Expected arm64 or x64.`,
		};
	}
	return {
		kind: "plan",
		plan: {
			mode: "bundle",
			version,
			arch: singleArch.data,
			outDir: customOutDir ?? join(repoRoot, "dist", "desktop"),
		},
	};
};

export const writeStampedPackageJson = (
	sourcePath: string,
	destinationPath: string,
	version: string,
) => {
	const raw = z
		.record(z.string(), z.unknown())
		.parse(JSON.parse(readFileSync(sourcePath, "utf8")));
	writeFileSync(
		destinationPath,
		`${JSON.stringify({ ...raw, version }, null, "\t")}\n`,
	);
};

export const sha256File = async (path: string): Promise<string> => {
	const hash = createHash("sha256");
	await pipeline(createReadStream(path), hash);
	return hash.digest("hex");
};

const run = (
	command: string,
	args: readonly string[],
	{
		cwd = root,
		stdio = "inherit",
	}: { cwd?: string; stdio?: StdioOptions } = {},
) => execFileSync(command, args, { cwd, stdio });

const writePayload = (dir: string, version: string) => {
	mkdirSync(dir, { recursive: true });
	cpSync(join(root, "package.json"), join(dir, "package.json"));
	writeFileSync(join(dir, "pnpm-workspace.yaml"), payloadWorkspace);
	writeFileSync(
		join(dir, "pnpm-lock.yaml"),
		withoutImporter(readFileSync(join(root, "pnpm-lock.yaml"), "utf8"), "web"),
	);
	for (const folder of payloadFolders) {
		cpSync(join(root, folder), join(dir, folder), {
			recursive: true,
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
	writeStampedPackageJson(
		join(dir, "package.json"),
		join(dir, "package.json"),
		version,
	);
};

const dropAsarIntegrity = (plist: string) => {
	run("plutil", ["-remove", "ElectronAsarIntegrity", plist]);
};

type DownloadArtifactOptions = {
	version: string;
	artifactName: string;
	platform: string;
	arch: string;
	force?: boolean;
	cacheRoot?: string;
	checksums?: Record<string, string>;
};

export const resolveElectronBundleForArch = async (
	arch: ReleaseArch,
	scratchDir: string,
	{
		hostArch = process.arch,
		electronPkgPath = createRequire(import.meta.url).resolve(
			"electron/package.json",
		),
	}: {
		hostArch?: string;
		electronPkgPath?: string;
	} = {},
): Promise<string> => {
	if (arch === hostArch) {
		const electronBinary = z
			.string()
			.parse(createRequire(electronPkgPath)("electron"));
		return electronAppBundle(electronBinary);
	}
	const { version: electronVersion } = z
		.object({ version: z.string().min(1) })
		.parse(JSON.parse(readFileSync(electronPkgPath, "utf8")));
	const electronRequire = createRequire(electronPkgPath);
	const { downloadArtifact, initializeProxy } = z
		.object({
			downloadArtifact: z.custom<
				(options: DownloadArtifactOptions) => Promise<string>
			>((fn) => typeof fn === "function"),
			initializeProxy: z
				.custom<() => void>((fn) => typeof fn === "function")
				.optional(),
		})
		.parse(electronRequire("@electron/get"));
	const { extract } = z
		.object({
			extract: z.custom<
				(zipPath: string, options: { dir: string }) => Promise<void>
			>((fn) => typeof fn === "function"),
		})
		.parse(electronRequire("@electron-internal/extract-zip"));
	if (
		process.env.HTTPS_PROXY ||
		process.env.https_proxy ||
		process.env.HTTP_PROXY ||
		process.env.http_proxy
	) {
		initializeProxy?.();
	}
	const useRemoteChecksums =
		Boolean(process.env.electron_use_remote_checksums) ||
		Boolean(process.env.npm_config_electron_use_remote_checksums);
	const checksums = useRemoteChecksums
		? undefined
		: z
				.record(z.string(), z.string())
				.parse(electronRequire("./checksums.json"));
	const zipPath = await downloadArtifact({
		version: electronVersion,
		artifactName: "electron",
		platform: "darwin",
		arch,
		force: process.env.force_no_cache === "true",
		cacheRoot: process.env.electron_config_cache,
		checksums,
	});
	const extractDir = join(scratchDir, `electron-darwin-${arch}`);
	rmSync(extractDir, { recursive: true, force: true });
	mkdirSync(extractDir, { recursive: true });
	await extract(zipPath, { dir: extractDir });
	const extractedApp = join(extractDir, "Electron.app");
	if (!existsSync(extractedApp)) {
		throw new Error(
			`Downloaded Electron archive for darwin-${arch} lacks Electron.app.`,
		);
	}
	return extractedApp;
};

const assembleBrandedBundle = ({
	sourceElectronBundle,
	payloadDir,
	icnsPath,
	workDir,
	version,
	codesignIdentity,
}: {
	sourceElectronBundle: string;
	payloadDir: string;
	icnsPath: string;
	workDir: string;
	version: string;
	codesignIdentity: string;
}): string => {
	const bundle = join(workDir, `${desktopIdentity.productName}.app`);
	const contents = join(bundle, "Contents");
	const resources = join(contents, "Resources");
	run("ditto", [sourceElectronBundle, bundle]);
	brandMacApp(bundle, {
		version,
		drawing: join(root, desktopIdentity.iconDrawing),
		scratch: join(workDir, "icon"),
		icnsPath,
	});
	rmSync(join(resources, "default_app.asar"), { force: true });
	dropAsarIntegrity(join(contents, "Info.plist"));
	run("ditto", [payloadDir, join(resources, "app")]);
	signMacApp(bundle, codesignIdentity);
	return bundle;
};

export const zipMacAppBundle = (bundlePath: string, zipPath: string) => {
	rmSync(zipPath, { force: true });
	run(
		"ditto",
		[
			"-c",
			"-k",
			"--sequesterRsrc",
			"--keepParent",
			basename(bundlePath),
			zipPath,
		],
		{ cwd: resolve(bundlePath, "..") },
	);
};

export const writeReleaseManifestForDir = async (
	outDir: string,
	version: string,
	requireComplete: boolean,
): Promise<string> => {
	const assets: Partial<Record<ReleaseTarget, ReleaseAsset>> = {};
	for (const arch of releaseArches) {
		const name = releaseArchiveName(version, arch);
		const archivePath = join(outDir, name);
		if (!existsSync(archivePath)) continue;
		const sha256 = await sha256File(archivePath);
		const size = statSync(archivePath).size;
		assets[`darwin-${arch}`] = { name, sha256, size };
	}
	const manifest = requireComplete
		? CompleteReleaseManifest.parse({ version, assets })
		: ReleaseManifest.parse({ version, assets });
	const manifestPath = join(outDir, releaseManifestName);
	const temporaryPath = join(
		outDir,
		`.${releaseManifestName}.${randomBytes(6).toString("hex")}.tmp`,
	);
	writeFileSync(temporaryPath, `${JSON.stringify(manifest, null, "\t")}\n`);
	renameSync(temporaryPath, manifestPath);
	return manifestPath;
};

const fail = (message: string): never => {
	process.stderr.write(`${message}\n`);
	process.exit(1);
};

const main = async () => {
	const { version: rootVersion } = z
		.object({ version: z.string().min(1) })
		.parse(JSON.parse(readFileSync(join(root, "package.json"), "utf8")));
	const parsed = parsePackArgs(process.argv.slice(2), {
		defaultVersion: rootVersion,
	});
	if (parsed.kind === "help") {
		process.stdout.write(`${packUsage}\n`);
		return;
	}
	if (parsed.kind === "error") {
		fail(parsed.message);
		return;
	}
	if (process.platform !== "darwin") {
		fail("Packing the desktop app needs macOS.");
	}
	if (!existsSync(join(root, "dist/web/index.html"))) {
		fail("dist/web is missing. Run `pnpm build` first.");
	}

	const { plan } = parsed;
	const codesignIdentity = resolveCodesignIdentity(process.env);
	const work = join(plan.outDir, `.pack-${process.pid}`);
	rmSync(work, { recursive: true, force: true });
	mkdirSync(work, { recursive: true });

	try {
		const payloadDir = join(work, "payload");
		writePayload(payloadDir, plan.version);
		const sharedIcnsPath = join(work, desktopIdentity.iconFile);
		writeMacAppIcon(
			join(root, desktopIdentity.iconDrawing),
			sharedIcnsPath,
			join(work, "shared-icon"),
		);

		if (plan.mode === "bundle") {
			const target = join(plan.outDir, `${desktopIdentity.productName}.app`);
			const archWork = join(work, `bundle-${plan.arch}`);
			mkdirSync(archWork, { recursive: true });
			const sourceElectron = await resolveElectronBundleForArch(
				plan.arch,
				join(work, "electron"),
			);
			const bundle = assembleBrandedBundle({
				sourceElectronBundle: sourceElectron,
				payloadDir,
				icnsPath: sharedIcnsPath,
				workDir: archWork,
				version: plan.version,
				codesignIdentity,
			});
			mkdirSync(plan.outDir, { recursive: true });
			rmSync(target, { recursive: true, force: true });
			renameSync(bundle, target);
			utimesSync(target, new Date(), new Date());
			process.stdout.write(`${target}\n`);
			return;
		}

		mkdirSync(plan.outDir, { recursive: true });
		const written: string[] = [];
		for (const arch of plan.arches) {
			const archWork = join(work, `release-${arch}`);
			mkdirSync(archWork, { recursive: true });
			const sourceElectron = await resolveElectronBundleForArch(
				arch,
				join(work, "electron"),
			);
			const bundle = assembleBrandedBundle({
				sourceElectronBundle: sourceElectron,
				payloadDir,
				icnsPath: sharedIcnsPath,
				workDir: archWork,
				version: plan.version,
				codesignIdentity,
			});
			const archiveName = releaseArchiveName(plan.version, arch);
			const tempZip = join(archWork, archiveName);
			zipMacAppBundle(bundle, tempZip);
			const finalZip = join(plan.outDir, archiveName);
			rmSync(finalZip, { force: true });
			renameSync(tempZip, finalZip);
			written.push(finalZip);
		}
		const requireComplete = plan.arches.length === releaseArches.length;
		const manifestPath = await writeReleaseManifestForDir(
			plan.outDir,
			plan.version,
			requireComplete,
		);
		written.push(manifestPath);
		for (const path of written) {
			process.stdout.write(`${path}\n`);
		}
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
};

if (import.meta.main) {
	await main();
}
