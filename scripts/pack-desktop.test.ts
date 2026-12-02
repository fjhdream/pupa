import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { desktopIdentity } from "../src/desktop/identity.ts";
import {
	CompleteReleaseManifest,
	ReleaseManifest,
	releaseArchiveName,
	releaseManifestName,
} from "../src/desktop/release.ts";
import {
	brandMacApp,
	resolveCodesignIdentity,
	signMacApp,
} from "./brand-mac-app.ts";
import {
	parsePackArgs,
	resolveElectronBundleForArch,
	sha256File,
	writeReleaseManifestForDir,
	writeStampedPackageJson,
	zipMacAppBundle,
} from "./pack-desktop.ts";

const repo = fileURLToPath(new URL("..", import.meta.url));
const scratchDirs: string[] = [];
after(() => {
	for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

const makeTempDir = (prefix: string) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratchDirs.push(dir);
	return dir;
};

test("parses default bundle mode and release packaging arguments", () => {
	assert.deepEqual(
		parsePackArgs([], {
			defaultVersion: "0.1.5",
			hostArch: "arm64",
			repoRoot: "/repo",
		}),
		{
			kind: "plan",
			plan: {
				mode: "bundle",
				version: "0.1.5",
				arch: "arm64",
				outDir: "/repo/dist/desktop",
			},
		},
	);

	assert.deepEqual(
		parsePackArgs(["--release", "--version", "v0.2.0-rc.1"], {
			defaultVersion: "0.1.5",
			hostArch: "arm64",
			repoRoot: "/repo",
		}),
		{
			kind: "plan",
			plan: {
				mode: "release",
				version: "0.2.0-rc.1",
				arches: ["arm64", "x64"],
				outDir: "/repo/dist/release",
			},
		},
	);

	assert.deepEqual(
		parsePackArgs(["--release", "--arch=x64", "--out-dir", "/tmp/out"], {
			defaultVersion: "0.1.5",
			hostArch: "arm64",
			repoRoot: "/repo",
		}),
		{
			kind: "plan",
			plan: {
				mode: "release",
				version: "0.1.5",
				arches: ["x64"],
				outDir: "/tmp/out",
			},
		},
	);

	assert.equal(
		parsePackArgs(["--help"], { defaultVersion: "0.1.5" }).kind,
		"help",
	);
	assert.equal(
		parsePackArgs(["--release", "--version", "bad"], {
			defaultVersion: "0.1.5",
		}).kind,
		"error",
	);
	assert.equal(
		parsePackArgs(["--release", "--arch", "ia32"], {
			defaultVersion: "0.1.5",
		}).kind,
		"error",
	);
	assert.equal(
		parsePackArgs(["--arch", "arm64", "--arch", "x64"], {
			defaultVersion: "0.1.5",
		}).kind,
		"error",
	);
});

test("resolves codesign identity defaulting to ad-hoc '-'", () => {
	assert.equal(resolveCodesignIdentity({}), "-");
	assert.equal(resolveCodesignIdentity({ PUPA_CODESIGN_IDENTITY: "   " }), "-");
	assert.equal(
		resolveCodesignIdentity({
			PUPA_CODESIGN_IDENTITY: " Developer ID Application: Example ",
		}),
		"Developer ID Application: Example",
	);
});

test("stamps release version into payload package.json without altering root package.json", () => {
	const dir = makeTempDir("pupa-stamp-pkg-");
	const source = join(dir, "source.json");
	const destination = join(dir, "dest.json");
	writeFileSync(
		source,
		JSON.stringify({ name: "pupa", version: "0.1.5", private: true }),
	);
	writeStampedPackageJson(source, destination, "0.4.2");
	const VersionedJson = z.object({ version: z.string() });
	assert.equal(
		VersionedJson.parse(JSON.parse(readFileSync(source, "utf8"))).version,
		"0.1.5",
	);
	assert.equal(
		VersionedJson.parse(JSON.parse(readFileSync(destination, "utf8"))).version,
		"0.4.2",
	);
});

test("resolves cross-arch Electron via electron/package.json into scratch without mutating electron/dist", async () => {
	const dir = makeTempDir("pupa-cross-electron-");
	const electronDir = join(dir, "node_modules", "electron");
	const distDir = join(
		electronDir,
		"dist",
		"Electron.app",
		"Contents",
		"MacOS",
	);
	mkdirSync(distDir, { recursive: true });
	writeFileSync(join(distDir, "Electron"), "host-arm64-binary");
	writeFileSync(
		join(electronDir, "index.js"),
		`module.exports = ${JSON.stringify(join(distDir, "Electron"))};\n`,
	);
	writeFileSync(
		join(electronDir, "checksums.json"),
		JSON.stringify({ "electron-v45.4.1-darwin-x64.zip": "deadbeef" }),
	);
	writeFileSync(
		join(electronDir, "package.json"),
		JSON.stringify({ name: "electron", version: "45.4.1", main: "index.js" }),
	);

	const getDir = join(electronDir, "node_modules", "@electron", "get");
	mkdirSync(getDir, { recursive: true });
	const callsLog = join(dir, "download-calls.json");
	writeFileSync(
		join(getDir, "package.json"),
		JSON.stringify({ name: "@electron/get", main: "index.js" }),
	);
	writeFileSync(
		join(getDir, "index.js"),
		[
			'const fs = require("node:fs");',
			`exports.downloadArtifact = async (opts) => { fs.writeFileSync(${JSON.stringify(callsLog)}, JSON.stringify(opts)); return "/fake/cache/electron-x64.zip"; };`,
		].join("\n"),
	);

	const extractDir = join(
		electronDir,
		"node_modules",
		"@electron-internal",
		"extract-zip",
	);
	mkdirSync(extractDir, { recursive: true });
	writeFileSync(
		join(extractDir, "package.json"),
		JSON.stringify({
			name: "@electron-internal/extract-zip",
			main: "index.js",
		}),
	);
	writeFileSync(
		join(extractDir, "index.js"),
		[
			'const fs = require("node:fs");',
			'const path = require("node:path");',
			"exports.extract = async (zipPath, { dir: target }) => {",
			'  const macos = path.join(target, "Electron.app", "Contents", "MacOS");',
			"  fs.mkdirSync(macos, { recursive: true });",
			'  fs.writeFileSync(path.join(macos, "Electron"), "from:" + zipPath);',
			"};",
		].join("\n"),
	);

	const scratch = join(dir, "scratch");
	const hostBundle = await resolveElectronBundleForArch("arm64", scratch, {
		hostArch: "arm64",
		electronPkgPath: join(electronDir, "package.json"),
	});
	assert.equal(hostBundle, join(electronDir, "dist", "Electron.app"));
	assert.equal(existsSync(callsLog), false);

	const x64Bundle = await resolveElectronBundleForArch("x64", scratch, {
		hostArch: "arm64",
		electronPkgPath: join(electronDir, "package.json"),
	});
	assert.equal(x64Bundle, join(scratch, "electron-darwin-x64", "Electron.app"));
	assert.equal(
		readFileSync(join(x64Bundle, "Contents", "MacOS", "Electron"), "utf8"),
		"from:/fake/cache/electron-x64.zip",
	);
	assert.equal(
		readFileSync(join(distDir, "Electron"), "utf8"),
		"host-arm64-binary",
	);
	const recorded = z
		.object({
			version: z.string(),
			platform: z.string(),
			arch: z.string(),
			checksums: z.record(z.string(), z.string()),
		})
		.parse(JSON.parse(readFileSync(callsLog, "utf8")));
	assert.equal(recorded.version, "45.4.1");
	assert.equal(recorded.platform, "darwin");
	assert.equal(recorded.arch, "x64");
	assert.deepEqual(recorded.checksums, {
		"electron-v45.4.1-darwin-x64.zip": "deadbeef",
	});
});

test("brands, signs, zips with ditto, and writes validated pupa-release.json on macOS", {
	skip: process.platform !== "darwin",
}, async () => {
	const dir = makeTempDir("pupa-pack-mac-");
	const outDir = join(dir, "release");
	mkdirSync(outDir, { recursive: true });

	for (const arch of ["arm64", "x64"] as const) {
		const bundle = join(
			dir,
			`work-${arch}`,
			`${desktopIdentity.productName}.app`,
		);
		const contents = join(bundle, "Contents");
		const macOs = join(contents, "MacOS");
		const resources = join(contents, "Resources");
		const appDir = join(resources, "app");
		mkdirSync(macOs, { recursive: true });
		mkdirSync(appDir, { recursive: true });
		writeFileSync(join(macOs, "Electron"), "#!/bin/sh\nexit 0\n");
		chmodSync(join(macOs, "Electron"), 0o755);
		writeFileSync(
			join(contents, "Info.plist"),
			[
				'<?xml version="1.0" encoding="UTF-8"?>',
				'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
				'<plist version="1.0"><dict>',
				"<key>CFBundleExecutable</key><string>Electron</string>",
				"<key>CFBundleIdentifier</key><string>com.github.Electron</string>",
				"</dict></plist>",
			].join("\n"),
		);
		writeStampedPackageJson(
			join(repo, "package.json"),
			join(appDir, "package.json"),
			"0.3.0",
		);
		brandMacApp(bundle, {
			version: "0.3.0",
			drawing: join(repo, desktopIdentity.iconDrawing),
			scratch: join(dir, `icon-${arch}`),
		});
		signMacApp(bundle);
		zipMacAppBundle(bundle, join(outDir, releaseArchiveName("0.3.0", arch)));
	}

	const manifestPath = await writeReleaseManifestForDir(outDir, "0.3.0", true);
	assert.equal(manifestPath, join(outDir, releaseManifestName));
	const manifest = CompleteReleaseManifest.parse(
		JSON.parse(readFileSync(manifestPath, "utf8")),
	);
	assert.equal(ReleaseManifest.safeParse(manifest).success, true);
	assert.equal(manifest.version, "0.3.0");
	assert.equal(
		manifest.assets["darwin-arm64"].sha256,
		await sha256File(join(outDir, "Pupa-0.3.0-darwin-arm64.zip")),
	);

	const unpackDir = join(dir, "unpacked");
	mkdirSync(unpackDir, { recursive: true });
	execFileSync("ditto", [
		"-x",
		"-k",
		"--noqtn",
		join(outDir, "Pupa-0.3.0-darwin-arm64.zip"),
		unpackDir,
	]);
	const unpackedApp = join(unpackDir, "Pupa.app");
	execFileSync("codesign", ["--verify", "--deep", "--strict", unpackedApp]);
	const plistJson = z
		.record(z.string(), z.unknown())
		.parse(
			JSON.parse(
				execFileSync(
					"plutil",
					[
						"-convert",
						"json",
						"-o",
						"-",
						join(unpackedApp, "Contents", "Info.plist"),
					],
					{ encoding: "utf8" },
				),
			),
		);
	assert.equal(plistJson.CFBundleIdentifier, desktopIdentity.bundleId);
	assert.equal(plistJson.CFBundleShortVersionString, "0.3.0");
	assert.equal(plistJson.CFBundleVersion, "0.3.0");
	const unpackedPkg = z
		.object({ version: z.string() })
		.parse(
			JSON.parse(
				readFileSync(
					join(unpackedApp, "Contents", "Resources", "app", "package.json"),
					"utf8",
				),
			),
		);
	assert.equal(unpackedPkg.version, "0.3.0");
});
