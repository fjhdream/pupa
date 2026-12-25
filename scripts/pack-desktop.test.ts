import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, type TestContext, test } from "node:test";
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
	writeRelease,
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

const macOnly = { skip: process.platform !== "darwin" };
const developerId = "Developer ID Application: Example (TEAM123456)";

const notaryCredentials = ["--key", "/keys/notary.p8", "--key-id", "KEY"];

// Puts recording stand-ins for Apple's tools first on PATH.
function fakeAppleTools(t: TestContext, xcrun = "") {
	const dir = makeTempDir("pupa-apple-tools-");
	const log = join(dir, "calls.log");
	writeFileSync(log, "");
	const script = [
		"#!/bin/sh",
		`{ printf '%s' "$(basename "$0")"; printf '\\t%s' "$@"; echo; } >> '${log}'`,
	].join("\n");
	for (const tool of ["codesign", "xcrun", "spctl"]) {
		writeFileSync(
			join(dir, tool),
			tool === "xcrun" ? `${script}\n${xcrun}` : script,
			{ mode: 0o755 },
		);
	}
	const path = process.env.PATH;
	process.env.PATH = `${dir}${delimiter}${path}`;
	t.after(() => {
		process.env.PATH = path;
	});
	return {
		dir,
		log,
		calls: () =>
			readFileSync(log, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => line.split("\t")),
	};
}

function writeSmallApp(dir: string, executable = "#!/bin/sh\nexit 0\n") {
	const app = join(dir, `${desktopIdentity.productName}.app`);
	const frameworks = join(app, "Contents", "Frameworks");
	const electron = join(frameworks, "Electron Framework.framework");
	const squirrel = join(frameworks, "Squirrel.framework");
	const helper = join(frameworks, "Electron Helper.app");
	const code = {
		crashpad: join(electron, "Versions/A/Helpers/chrome_crashpad_handler"),
		ffmpeg: join(electron, "Versions/A/Libraries/libffmpeg.dylib"),
		shipIt: join(squirrel, "Versions/A/Resources/ShipIt"),
		addon: join(app, "Contents/Resources/app/node_modules/addon/addon.node"),
	};
	for (const path of [
		...Object.values(code),
		join(electron, "Versions/A/Electron Framework"),
		join(squirrel, "Versions/A/Squirrel"),
		join(helper, "Contents/MacOS/Electron Helper"),
	]) {
		mkdirSync(dirname(path), { recursive: true });
		copyFileSync("/usr/bin/true", path);
	}
	writeFileSync(join(electron, "Versions/A/Resources.pak"), "not code");
	symlinkSync("A", join(electron, "Versions/Current"));
	symlinkSync("Versions/Current/Libraries", join(electron, "Libraries"));
	const main = join(app, "Contents/MacOS", desktopIdentity.executable);
	mkdirSync(dirname(main), { recursive: true });
	writeFileSync(main, executable, { mode: 0o755 });
	return { app, electron, squirrel, helper, code, main };
}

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

test(
	"signs every Mach-O file with the hardened runtime before the bundle that holds it",
	macOnly,
	(t) => {
		const tools = fakeAppleTools(t);
		const small = writeSmallApp(
			makeTempDir("pupa-sign-"),
			`#!/bin/sh\nprintf 'started\\t%s\\n' "$ELECTRON_RUN_AS_NODE" >> '${tools.log}'\n`,
		);
		signMacApp(small.app, developerId);

		const calls = tools.calls();
		const signings = calls.filter((call) => call.includes("--sign"));
		const signed = signings.map((call) => call.at(-1) ?? "");
		for (const [inner, outer] of [
			[small.code.crashpad, small.electron],
			[small.code.ffmpeg, small.electron],
			[small.code.shipIt, small.squirrel],
			[small.code.addon, small.app],
			[small.electron, small.app],
			[small.squirrel, small.app],
			[small.helper, small.app],
		] as const) {
			assert.ok(signed.includes(inner), `${inner} is not signed`);
			assert.ok(
				signed.lastIndexOf(inner) < signed.indexOf(outer),
				`${inner} is signed after ${outer}`,
			);
		}
		for (const call of signings) {
			assert.match(call.join(" "), /--options runtime --timestamp/);
			assert.equal(call[call.indexOf("--sign") + 1], developerId);
		}
		assert.equal(signed.filter((path) => path.endsWith(".pak")).length, 0);

		const entitled = signings.filter((call) => call.includes("--entitlements"));
		assert.deepEqual(
			entitled.map((call) => call.at(-1)),
			[small.helper, small.app],
		);
		for (const call of entitled) {
			const file = call[call.indexOf("--entitlements") + 1] ?? "";
			assert.deepEqual(
				JSON.parse(
					execFileSync("plutil", ["-convert", "json", "-o", "-", file], {
						encoding: "utf8",
					}),
				),
				{ "com.apple.security.cs.allow-jit": true },
			);
		}
		assert.deepEqual(calls.at(-1), ["started", "1"]);
	},
);

test(
	"signs ad hoc in one deep pass, without the hardened runtime or a launch",
	macOnly,
	(t) => {
		const tools = fakeAppleTools(t);
		const { app } = writeSmallApp(
			makeTempDir("pupa-ad-hoc-"),
			"#!/bin/sh\nexit 1\n",
		);
		signMacApp(app, "-");
		assert.deepEqual(tools.calls(), [
			["codesign", "--force", "--deep", "--sign", "-", app],
			["codesign", "--verify", "--deep", "--strict", app],
		]);
	},
);

test(
	"refuses a signed app that fails its first start, unless this computer cannot run it",
	macOnly,
	(t) => {
		fakeAppleTools(t);
		const broken = writeSmallApp(
			makeTempDir("pupa-broken-"),
			"#!/bin/sh\nexit 1\n",
		);
		assert.throws(
			() => signMacApp(broken.app, developerId),
			/does not start \(exit code 1\)/,
		);

		const foreign = writeSmallApp(makeTempDir("pupa-foreign-"));
		const powerPc = Buffer.alloc(4096);
		powerPc.writeUInt32LE(0xfeedfacf, 0);
		powerPc.writeUInt32LE(0x01000012, 4);
		powerPc.writeUInt32LE(2, 12);
		writeFileSync(foreign.main, powerPc);
		signMacApp(foreign.app, developerId);
	},
);

test(
	"archives each app after Apple accepts it and the ticket is stapled",
	macOnly,
	async (t) => {
		const tools = fakeAppleTools(
			t,
			[
				'case "$1 $2" in',
				'"notarytool submit") [ -s "$3" ] && echo \'{"id":"42","status":"Accepted"}\' ;;',
				'"stapler staple") echo ticket > "$3/Contents/CodeResources" ;;',
				"*) exit 1 ;;",
				"esac",
			].join("\n"),
		);
		const dir = makeTempDir("pupa-notarize-");
		const outDir = join(dir, "release");
		mkdirSync(outDir);
		const apps = (["arm64", "x64"] as const).map((arch) => ({
			arch,
			bundle: writeSmallApp(join(dir, arch)).app,
		}));
		const written = await writeRelease(apps, {
			version: "0.3.0",
			outDir,
			notaryCredentials,
		});

		const manifest = CompleteReleaseManifest.parse(
			JSON.parse(readFileSync(join(outDir, releaseManifestName), "utf8")),
		);
		for (const { arch, bundle } of apps) {
			const archive = join(outDir, releaseArchiveName("0.3.0", arch));
			assert.ok(written.includes(archive));
			assert.equal(
				manifest.assets[`darwin-${arch}`].sha256,
				await sha256File(archive),
			);
			const unpacked = join(dir, `unpacked-${arch}`);
			execFileSync("ditto", ["-x", "-k", archive, unpacked]);
			assert.equal(
				readFileSync(join(unpacked, "Pupa.app/Contents/CodeResources"), "utf8"),
				"ticket\n",
			);
			assert.ok(
				tools
					.calls()
					.some((call) => call[0] === "spctl" && call.at(-1) === bundle),
				`Gatekeeper did not assess ${bundle}`,
			);
		}
		const submission = tools
			.calls()
			.find((call) => call[2] === "submit")
			?.join(" ");
		assert.match(
			submission ?? "",
			/--key \/keys\/notary\.p8 --key-id KEY --wait/,
		);
	},
);

for (const exitCode of [0, 1]) {
	test(
		`reports Apple's log and leaves no archive when notarytool rejects with exit code ${exitCode}`,
		macOnly,
		async (t) => {
			fakeAppleTools(
				t,
				[
					'case "$2 $3" in',
					"\"log 42\") echo 'The signature does not include a secure timestamp.' ;;",
					`submit*) echo '{"id":"42","status":"Invalid"}'; exit ${exitCode} ;;`,
					"*) exit 1 ;;",
					"esac",
				].join("\n"),
			);
			const dir = makeTempDir("pupa-rejected-");
			const outDir = join(dir, "release");
			mkdirSync(outDir);
			const { app } = writeSmallApp(join(dir, "arm64"));
			await assert.rejects(
				writeRelease([{ arch: "arm64", bundle: app }], {
					version: "0.3.0",
					outDir,
					notaryCredentials,
				}),
				/Invalid\n.*does not include a secure timestamp/,
			);
			assert.deepEqual(readdirSync(outDir), []);
		},
	);
}

test(
	"refuses to build a signed release without the notary settings",
	macOnly,
	(t) => {
		const tools = fakeAppleTools(t);
		const outDir = join(makeTempDir("pupa-no-notary-"), "release");
		const { PUPA_NOTARY_KEY_FILE, PUPA_NOTARY_ISSUER_ID, ...env } = process.env;
		const packed = spawnSync(
			process.execPath,
			[join(repo, "scripts/pack-desktop.ts"), "--release", "--out-dir", outDir],
			{
				encoding: "utf8",
				env: {
					...env,
					PUPA_CODESIGN_IDENTITY: developerId,
					PUPA_NOTARY_KEY_ID: "KEY",
				},
			},
		);
		assert.equal(packed.status, 1);
		assert.match(
			packed.stderr,
			/needs PUPA_NOTARY_KEY_FILE, PUPA_NOTARY_ISSUER_ID\./,
		);
		assert.equal(existsSync(outDir), false);
		assert.deepEqual(tools.calls(), []);
	},
);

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
