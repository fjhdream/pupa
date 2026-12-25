import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { bundleInfo, desktopIdentity } from "./identity.ts";
import {
	bundlePathFromExecutable,
	checkBundleReplaceable,
	cleanStaleStagingDirs,
	spawnDetachedSwapper,
	stageVerifiedUpdate,
	UpdateVerificationError,
} from "./install-update.ts";
import { releaseArchiveName } from "./release.ts";

const scratchDirs: string[] = [];
after(() => {
	for (const dir of scratchDirs) {
		try {
			chmodSync(dir, 0o755);
		} catch {}
		rmSync(dir, { recursive: true, force: true });
	}
});

const makeTempDir = (prefix: string) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratchDirs.push(dir);
	return dir;
};

const createSignedMacBundle = (
	bundlePath: string,
	{
		version,
		bundleId = desktopIdentity.bundleId,
		marker = version,
	}: { version: string; bundleId?: string; marker?: string },
) => {
	const contents = join(bundlePath, "Contents");
	const macOs = join(contents, "MacOS");
	const resources = join(contents, "Resources");
	mkdirSync(macOs, { recursive: true });
	mkdirSync(resources, { recursive: true });
	const executable = join(macOs, desktopIdentity.executable);
	writeFileSync(executable, `#!/bin/sh\necho "${marker}"\n`, { mode: 0o755 });
	writeFileSync(join(resources, "version.txt"), marker);
	const info = {
		...bundleInfo(version),
		CFBundleIdentifier: bundleId,
	};
	writeFileSync(
		join(contents, "Info.plist"),
		[
			'<?xml version="1.0" encoding="UTF-8"?>',
			'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
			'<plist version="1.0"><dict></dict></plist>',
		].join("\n"),
	);
	for (const [key, value] of Object.entries(info)) {
		execFileSync("plutil", [
			"-replace",
			key,
			"-string",
			value,
			join(contents, "Info.plist"),
		]);
	}
	execFileSync("codesign", ["--force", "--deep", "--sign", "-", bundlePath]);
};

const zipBundle = (bundlePath: string, zipPath: string) => {
	execFileSync(
		"ditto",
		["-c", "-k", "--sequesterRsrc", "--keepParent", "Pupa.app", zipPath],
		{ cwd: dirname(bundlePath) },
	);
	const bytes = readFileSync(zipPath);
	return {
		sha256: createHash("sha256").update(bytes).digest("hex"),
		size: bytes.length,
	};
};

test("checks bundle replaceability across dev, DMG, translocation, and permissions", () => {
	assert.equal(
		bundlePathFromExecutable("/Applications/Pupa.app/Contents/MacOS/Pupa"),
		"/Applications/Pupa.app",
	);
	assert.equal(bundlePathFromExecutable("/usr/local/bin/node"), undefined);

	assert.equal(
		checkBundleReplaceable({
			platform: "linux",
			isPackaged: true,
			execPath: "/Applications/Pupa.app/Contents/MacOS/Pupa",
		}).ok,
		false,
	);
	assert.deepEqual(
		checkBundleReplaceable({
			platform: "darwin",
			isPackaged: false,
			execPath: "/Applications/Pupa.app/Contents/MacOS/Pupa",
		}),
		{
			ok: false,
			reason: "not-packaged",
			message: "未打包的开发模式不支持原地自动更新。",
		},
	);

	const dir = makeTempDir("pupa-replaceable-");
	const appDir = join(dir, "Pupa.app");
	mkdirSync(join(appDir, "Contents", "MacOS"), { recursive: true });
	const allowed = checkBundleReplaceable({
		platform: "darwin",
		isPackaged: true,
		execPath: join(appDir, "Contents", "MacOS", "Pupa"),
	});
	assert.equal(allowed.ok, true);

	const translocatedParent = join(dir, "AppTranslocation", "guid");
	const translocatedApp = join(translocatedParent, "Pupa.app");
	mkdirSync(translocatedApp, { recursive: true });
	const translocated = checkBundleReplaceable({
		platform: "darwin",
		isPackaged: true,
		bundlePathOverride: translocatedApp,
	});
	assert.equal(translocated.ok, false);
	if (!translocated.ok) assert.equal(translocated.reason, "translocated");

	const lockedDir = join(dir, "locked");
	const lockedApp = join(lockedDir, "Pupa.app");
	mkdirSync(lockedApp, { recursive: true });
	chmodSync(lockedDir, 0o555);
	try {
		const denied = checkBundleReplaceable({
			platform: "darwin",
			isPackaged: true,
			bundlePathOverride: lockedApp,
		});
		assert.equal(denied.ok, false);
		if (!denied.ok) assert.equal(denied.reason, "not-writable");
	} finally {
		chmodSync(lockedDir, 0o755);
	}
});

test("verifies SHA-256, Info.plist identity and version, and codesign before staging in target parent dir", {
	skip: process.platform !== "darwin",
}, async () => {
	const dir = makeTempDir("pupa-stage-");
	const appsDir = join(dir, "Applications");
	const targetApp = join(appsDir, "Pupa.app");
	createSignedMacBundle(targetApp, { version: "0.1.5" });

	const staleDir = join(appsDir, ".pupa-update-99999999-deadbeef");
	mkdirSync(staleDir, { recursive: true });

	const buildDir = join(dir, "build");
	const candidateApp = join(buildDir, "Pupa.app");
	createSignedMacBundle(candidateApp, { version: "0.2.0" });
	const zipPath = join(dir, releaseArchiveName("0.2.0", "arm64"));
	const { sha256, size } = zipBundle(candidateApp, zipPath);
	const asset = {
		name: releaseArchiveName("0.2.0", "arm64"),
		sha256,
		size,
	};

	await assert.rejects(
		stageVerifiedUpdate({
			zipPath,
			expectedAsset: { ...asset, sha256: "0".repeat(64) },
			targetVersion: "0.2.0",
			targetBundlePath: targetApp,
		}),
		(err: unknown) =>
			err instanceof UpdateVerificationError && err.code === "sha256-mismatch",
	);

	await assert.rejects(
		stageVerifiedUpdate({
			zipPath,
			expectedAsset: asset,
			githubDigest: `sha256:${"f".repeat(64)}`,
			targetVersion: "0.2.0",
			targetBundlePath: targetApp,
		}),
		(err: unknown) =>
			err instanceof UpdateVerificationError && err.code === "digest-mismatch",
	);

	await assert.rejects(
		stageVerifiedUpdate({
			zipPath,
			expectedAsset: asset,
			targetVersion: "0.9.9",
			targetBundlePath: targetApp,
		}),
		(err: unknown) =>
			err instanceof UpdateVerificationError && err.code === "version-mismatch",
	);

	const wrongIdDir = join(dir, "wrong-id");
	const wrongIdApp = join(wrongIdDir, "Pupa.app");
	createSignedMacBundle(wrongIdApp, {
		version: "0.2.0",
		bundleId: "com.example.other",
	});
	const wrongZip = join(dir, "wrong.zip");
	const wrongMeta = zipBundle(wrongIdApp, wrongZip);
	await assert.rejects(
		stageVerifiedUpdate({
			zipPath: wrongZip,
			expectedAsset: {
				name: asset.name,
				sha256: wrongMeta.sha256,
				size: wrongMeta.size,
			},
			targetVersion: "0.2.0",
			targetBundlePath: targetApp,
		}),
		(err: unknown) =>
			err instanceof UpdateVerificationError &&
			err.code === "bundle-id-mismatch",
	);

	const unsignedDir = join(dir, "corrupted-sig");
	const corruptedApp = join(unsignedDir, "Pupa.app");
	createSignedMacBundle(corruptedApp, { version: "0.2.0" });
	writeFileSync(
		join(corruptedApp, "Contents", "MacOS", desktopIdentity.executable),
		"#!/bin/sh\necho tampered\n",
	);
	const corruptedZip = join(dir, "corrupted.zip");
	const corruptedMeta = zipBundle(corruptedApp, corruptedZip);
	await assert.rejects(
		stageVerifiedUpdate({
			zipPath: corruptedZip,
			expectedAsset: {
				name: asset.name,
				sha256: corruptedMeta.sha256,
				size: corruptedMeta.size,
			},
			targetVersion: "0.2.0",
			targetBundlePath: targetApp,
		}),
		(err: unknown) =>
			err instanceof UpdateVerificationError && err.code === "codesign-invalid",
	);

	const staged = await stageVerifiedUpdate({
		zipPath,
		expectedAsset: asset,
		githubDigest: `sha256:${sha256}`,
		targetVersion: "0.2.0",
		targetBundlePath: targetApp,
	});
	assert.equal(existsSync(staleDir), false);
	assert.equal(dirname(staged.stagingDir), appsDir);
	assert.equal(
		readFileSync(
			join(staged.stagedBundlePath, "Contents", "Resources", "version.txt"),
			"utf8",
		),
		"0.2.0",
	);
	cleanStaleStagingDirs(appsDir);
	assert.equal(existsSync(staged.stagedBundlePath), true);
});

test("real /bin/sh swapper waits for parent PID, swaps atomically, honors relaunch flag, and rolls back on mv failure", {
	skip: process.platform !== "darwin",
}, async () => {
	const dir = makeTempDir("pupa-swap space-");
	const binDir = join(dir, "bin");
	const openLog = join(dir, "opened.txt");
	mkdirSync(binDir, { recursive: true });
	writeFileSync(
		join(binDir, "open"),
		`#!/bin/sh\nprintf '%s' "$1" > ${JSON.stringify(openLog)}\n`,
		{ mode: 0o755 },
	);
	const swapEnv = {
		...process.env,
		PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
	};

	const appsDir = join(dir, "Apps $1");
	const targetApp = join(appsDir, "Pupa.app");
	const stagingDir = join(appsDir, ".pupa-update-test-1");
	const stagedApp = join(stagingDir, "Pupa.app");
	createSignedMacBundle(targetApp, { version: "0.1.5" });
	createSignedMacBundle(stagedApp, { version: "0.2.0" });

	const fakeParent = spawn(
		process.execPath,
		["-e", "setTimeout(() => {}, 180)"],
		{
			stdio: "ignore",
		},
	);
	assert.ok(fakeParent.pid !== undefined);

	const swapper = spawnDetachedSwapper({
		parentPid: fakeParent.pid,
		targetBundlePath: targetApp,
		stagedBundlePath: stagedApp,
		relaunch: true,
		programDefinitions: [],
		env: swapEnv,
	});
	const swapDone = once(swapper, "exit");

	await delay(40);
	assert.equal(
		readFileSync(
			join(targetApp, "Contents", "Resources", "version.txt"),
			"utf8",
		),
		"0.1.5",
	);

	const [exitCode] = await swapDone;
	assert.equal(exitCode, 0);
	assert.equal(
		readFileSync(
			join(targetApp, "Contents", "Resources", "version.txt"),
			"utf8",
		),
		"0.2.0",
	);
	assert.equal(existsSync(stagingDir), false);
	assert.deepEqual(
		readdirSync(appsDir).filter((entry) => entry.includes("backup")),
		[],
	);
	assert.equal(readFileSync(openLog, "utf8"), targetApp);

	rmSync(openLog, { force: true });
	const quietStageDir = join(appsDir, ".pupa-update-test-2");
	const quietStagedApp = join(quietStageDir, "Pupa.app");
	createSignedMacBundle(quietStagedApp, { version: "0.2.1" });
	const deadParent = spawn(process.execPath, ["-e", "process.exit(0)"], {
		stdio: "ignore",
	});
	await once(deadParent, "exit");
	assert.ok(deadParent.pid !== undefined);

	const quietSwapper = spawnDetachedSwapper({
		parentPid: deadParent.pid,
		targetBundlePath: targetApp,
		stagedBundlePath: quietStagedApp,
		relaunch: false,
		programDefinitions: [],
		env: swapEnv,
	});
	const [quietCode] = await once(quietSwapper, "exit");
	assert.equal(quietCode, 0);
	assert.equal(
		readFileSync(
			join(targetApp, "Contents", "Resources", "version.txt"),
			"utf8",
		),
		"0.2.1",
	);
	assert.equal(existsSync(openLog), false);

	const lockedStageDir = join(appsDir, ".pupa-update-locked");
	const lockedStagedApp = join(lockedStageDir, "Pupa.app");
	createSignedMacBundle(lockedStagedApp, { version: "0.3.0" });
	chmodSync(lockedStageDir, 0o555);
	try {
		const failedSwapper = spawnDetachedSwapper({
			parentPid: deadParent.pid,
			targetBundlePath: targetApp,
			stagedBundlePath: lockedStagedApp,
			relaunch: true,
			programDefinitions: [],
			env: swapEnv,
		});
		const [failedCode] = await once(failedSwapper, "exit");
		assert.equal(failedCode, 1);
		assert.equal(
			readFileSync(
				join(targetApp, "Contents", "Resources", "version.txt"),
				"utf8",
			),
			"0.2.1",
		);
		assert.equal(existsSync(openLog), false);
	} finally {
		chmodSync(lockedStageDir, 0o755);
	}
});
