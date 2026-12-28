import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	accessSync,
	constants,
	createReadStream,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { desktopIdentity } from "./identity.ts";
import { t } from "./language.ts";
import { parseGitHubSha256Digest, type ReleaseAsset } from "./release.ts";

const execFileAsync = promisify(execFile);

const stagingPrefix = ".pupa-update-";

export type UpdateVerificationCode =
	| "invalid-digest"
	| "digest-mismatch"
	| "size-mismatch"
	| "sha256-mismatch"
	| "extract-failed"
	| "missing-bundle"
	| "invalid-plist"
	| "bundle-id-mismatch"
	| "version-mismatch"
	| "codesign-invalid"
	| "stage-failed";

export class UpdateVerificationError extends Error {
	readonly code: UpdateVerificationCode;

	constructor(code: UpdateVerificationCode, message: string) {
		super(message);
		this.name = "UpdateVerificationError";
		this.code = code;
	}
}

export type BundleReplaceability =
	| { readonly ok: true; readonly bundlePath: string }
	| {
			readonly ok: false;
			readonly reason:
				| "unsupported-platform"
				| "not-packaged"
				| "not-app-bundle"
				| "read-only-volume"
				| "translocated"
				| "not-writable";
			readonly message: string;
	  };

export const bundlePathFromExecutable = (
	execPath: string,
): string | undefined => {
	const macOsDir = dirname(execPath);
	const contentsDir = dirname(macOsDir);
	const bundleDir = dirname(contentsDir);
	if (
		basename(macOsDir) === "MacOS" &&
		basename(contentsDir) === "Contents" &&
		bundleDir.endsWith(".app")
	) {
		return bundleDir;
	}
	return undefined;
};

export const checkBundleReplaceable = ({
	platform = process.platform,
	isPackaged,
	execPath = process.execPath,
	bundlePathOverride,
}: {
	platform?: NodeJS.Platform;
	isPackaged: boolean;
	execPath?: string;
	bundlePathOverride?: string;
}): BundleReplaceability => {
	if (platform !== "darwin") {
		return {
			ok: false,
			reason: "unsupported-platform",
			message: t(
				"自动更新仅支持 macOS 应用。",
				"Automatic updates require the macOS app.",
			),
		};
	}
	if (!isPackaged && bundlePathOverride === undefined) {
		return {
			ok: false,
			reason: "not-packaged",
			message: t(
				"未打包的开发模式不支持原地自动更新。",
				"Automatic updates are unavailable in unpackaged development builds.",
			),
		};
	}
	const candidate =
		bundlePathOverride !== undefined
			? resolve(bundlePathOverride)
			: bundlePathFromExecutable(execPath);
	if (
		candidate === undefined ||
		!candidate.endsWith(".app") ||
		!existsSync(candidate)
	) {
		return {
			ok: false,
			reason: "not-app-bundle",
			message: t(
				"找不到当前运行的 Pupa.app 应用包。",
				"Could not find the running Pupa.app bundle.",
			),
		};
	}
	let realBundlePath: string;
	try {
		realBundlePath = realpathSync(candidate);
	} catch {
		return {
			ok: false,
			reason: "not-writable",
			message: t(
				"无法读取 Pupa.app 所在路径。",
				"Could not read the path to Pupa.app.",
			),
		};
	}
	if (
		candidate.includes("/AppTranslocation/") ||
		realBundlePath.includes("/AppTranslocation/")
	) {
		return {
			ok: false,
			reason: "translocated",
			message: t(
				"Pupa 正在系统的临时隔离目录中运行。请先把 Pupa.app 移到「应用程序」文件夹后再更新。",
				"Pupa is running in a temporary quarantine folder. Move Pupa.app to Applications before updating.",
			),
		};
	}
	if (
		candidate.startsWith("/Volumes/") ||
		realBundlePath.startsWith("/Volumes/")
	) {
		return {
			ok: false,
			reason: "read-only-volume",
			message: t(
				"Pupa 正在挂载的磁盘镜像中运行。请先把 Pupa.app 拖到「应用程序」文件夹后再更新。",
				"Pupa is running from a mounted disk image. Drag Pupa.app to Applications before updating.",
			),
		};
	}
	try {
		accessSync(realBundlePath, constants.W_OK);
		accessSync(dirname(realBundlePath), constants.W_OK);
	} catch {
		return {
			ok: false,
			reason: "not-writable",
			message: t(
				"没有权限替换 Pupa.app。请确认你对它所在的文件夹有写权限后再试。",
				"Cannot replace Pupa.app. Check that you can write to its folder and try again.",
			),
		};
	}
	return { ok: true, bundlePath: realBundlePath };
};

const computeSha256 = async (path: string): Promise<string> => {
	const hash = createHash("sha256");
	await pipeline(createReadStream(path), hash);
	return hash.digest("hex");
};

const isProcessAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code =
			error instanceof Error && "code" in error ? error.code : undefined;
		return code === "EPERM";
	}
};

export const cleanStaleStagingDirs = (parentDir: string) => {
	let entries: string[];
	try {
		entries = readdirSync(parentDir);
	} catch {
		return;
	}
	for (const entry of entries) {
		if (!entry.startsWith(stagingPrefix)) continue;
		const rest = entry.slice(stagingPrefix.length);
		const pidPart = rest.split("-")[0] ?? "";
		const pid = Number(pidPart);
		if (
			/^\d+$/.test(pidPart) &&
			Number.isSafeInteger(pid) &&
			pid > 0 &&
			!isProcessAlive(pid)
		) {
			try {
				rmSync(join(parentDir, entry), { recursive: true, force: true });
			} catch {}
		}
	}
};

const InfoPlistJson = z.object({
	CFBundleIdentifier: z.string(),
	CFBundleShortVersionString: z.string(),
});

export const stageVerifiedUpdate = async ({
	zipPath,
	expectedAsset,
	githubDigest,
	targetVersion,
	targetBundlePath,
	expectedBundleId = desktopIdentity.bundleId,
	expectedBundleName = `${desktopIdentity.productName}.app`,
}: {
	zipPath: string;
	expectedAsset: ReleaseAsset;
	githubDigest?: string | null;
	targetVersion: string;
	targetBundlePath: string;
	expectedBundleId?: string;
	expectedBundleName?: string;
}): Promise<{ stagedBundlePath: string; stagingDir: string }> => {
	const parsedDigest = parseGitHubSha256Digest(githubDigest);
	if (parsedDigest.kind === "invalid") {
		throw new UpdateVerificationError(
			"invalid-digest",
			t(
				"GitHub 发布产物的摘要格式无效。",
				"The GitHub release asset digest is invalid.",
			),
		);
	}
	if (
		parsedDigest.kind === "sha256" &&
		parsedDigest.sha256 !== expectedAsset.sha256
	) {
		throw new UpdateVerificationError(
			"digest-mismatch",
			t(
				"GitHub 发布产物摘要与 pupa-release.json 不一致。",
				"The GitHub release asset digest differs from pupa-release.json.",
			),
		);
	}

	const actualSize = statSync(zipPath).size;
	if (actualSize !== expectedAsset.size) {
		throw new UpdateVerificationError(
			"size-mismatch",
			t(
				`更新包大小不匹配（预期 ${expectedAsset.size} 字节，实际 ${actualSize} 字节）。`,
				`The update size was incorrect. Expected ${expectedAsset.size} bytes and received ${actualSize}.`,
			),
		);
	}
	const actualSha256 = await computeSha256(zipPath);
	if (actualSha256 !== expectedAsset.sha256) {
		throw new UpdateVerificationError(
			"sha256-mismatch",
			t(
				"更新包 SHA-256 校验未通过。",
				"The update failed SHA-256 verification.",
			),
		);
	}

	const extractDir = mkdtempSync(join(tmpdir(), "pupa-update-extract-"));
	try {
		try {
			await execFileAsync("ditto", [
				"-x",
				"-k",
				"--noqtn",
				zipPath,
				extractDir,
			]);
		} catch {
			throw new UpdateVerificationError(
				"extract-failed",
				t("解压更新包失败。", "Could not extract the update."),
			);
		}

		const extractedBundle = join(extractDir, expectedBundleName);
		let bundleStat: ReturnType<typeof lstatSync>;
		try {
			bundleStat = lstatSync(extractedBundle);
		} catch {
			throw new UpdateVerificationError(
				"missing-bundle",
				t(
					`更新包内缺少 ${expectedBundleName}。`,
					`The update is missing ${expectedBundleName}.`,
				),
			);
		}
		if (!bundleStat.isDirectory() || bundleStat.isSymbolicLink()) {
			throw new UpdateVerificationError(
				"missing-bundle",
				t(
					`更新包内的 ${expectedBundleName} 不是有效的应用目录。`,
					`The update contains an invalid app folder for ${expectedBundleName}.`,
				),
			);
		}

		let plistRaw: string;
		try {
			const { stdout } = await execFileAsync(
				"plutil",
				[
					"-convert",
					"json",
					"-o",
					"-",
					join(extractedBundle, "Contents", "Info.plist"),
				],
				{ encoding: "utf8" },
			);
			plistRaw = stdout;
		} catch {
			throw new UpdateVerificationError(
				"invalid-plist",
				t(
					"无法读取更新包内的 Info.plist。",
					"Could not read Info.plist in the update.",
				),
			);
		}
		let parsedPlist: z.infer<typeof InfoPlistJson>;
		try {
			parsedPlist = InfoPlistJson.parse(JSON.parse(plistRaw));
		} catch {
			throw new UpdateVerificationError(
				"invalid-plist",
				t(
					"更新包内的 Info.plist 缺少必要字段。",
					"Info.plist in the update is missing required fields.",
				),
			);
		}
		if (parsedPlist.CFBundleIdentifier !== expectedBundleId) {
			throw new UpdateVerificationError(
				"bundle-id-mismatch",
				t(
					`更新包的 Bundle Identifier 不匹配（收到 ${parsedPlist.CFBundleIdentifier}）。`,
					`The update has an unexpected bundle identifier (${parsedPlist.CFBundleIdentifier}).`,
				),
			);
		}
		if (parsedPlist.CFBundleShortVersionString !== targetVersion) {
			throw new UpdateVerificationError(
				"version-mismatch",
				t(
					`更新包版本号不匹配（预期 ${targetVersion}，收到 ${parsedPlist.CFBundleShortVersionString}）。`,
					`The update version was incorrect. Expected ${targetVersion} and received ${parsedPlist.CFBundleShortVersionString}.`,
				),
			);
		}

		try {
			await execFileAsync("codesign", [
				"--verify",
				"--deep",
				"--strict",
				extractedBundle,
			]);
		} catch {
			throw new UpdateVerificationError(
				"codesign-invalid",
				t(
					"更新包代码签名校验未通过。",
					"The update failed code signature verification.",
				),
			);
		}

		const parentDir = dirname(targetBundlePath);
		cleanStaleStagingDirs(parentDir);
		const stagingDir = join(
			parentDir,
			`${stagingPrefix}${process.pid}-${randomBytes(6).toString("hex")}`,
		);
		const stagedBundlePath = join(stagingDir, basename(targetBundlePath));
		try {
			mkdirSync(stagingDir, { mode: 0o700 });
			await execFileAsync("ditto", [
				"--noqtn",
				extractedBundle,
				stagedBundlePath,
			]);
			await execFileAsync("codesign", [
				"--verify",
				"--deep",
				"--strict",
				stagedBundlePath,
			]);
		} catch (error) {
			rmSync(stagingDir, { recursive: true, force: true });
			if (error instanceof UpdateVerificationError) throw error;
			throw new UpdateVerificationError(
				"stage-failed",
				t(
					"无法把新版本写入应用所在目录，请检查磁盘空间和目录权限。",
					"Could not write the new version to the app folder. Check disk space and folder permissions.",
				),
			);
		}

		return { stagedBundlePath, stagingDir };
	} finally {
		rmSync(extractDir, { recursive: true, force: true });
	}
};

export const SWAP_SCRIPT = [
	"set -eu",
	'parent_pid="$1"',
	'target_app="$2"',
	'staged_app="$3"',
	'relaunch="$4"',
	"shift 4",
	"attempts=0",
	'while kill -0 "$parent_pid" 2>/dev/null; do',
	"  attempts=$((attempts + 1))",
	'  if [ "$attempts" -ge 600 ]; then',
	"    exit 1",
	"  fi",
	"  sleep 0.1",
	"done",
	'if [ ! -d "$staged_app" ]; then',
	"  exit 1",
	"fi",
	// The background programs run from the app, so they stop for the swap. Only
	// the definitions of those that ran stay in "$@".
	'domain="gui/$(id -u)"',
	"for definition do",
	"  shift",
	'  service="$domain/$(basename "$definition" .plist)"',
	'  if launchctl print "$service" >/dev/null 2>&1; then',
	'    launchctl bootout "$service" >/dev/null 2>&1 || true',
	"    attempts=0",
	'    while [ "$attempts" -lt 300 ] && launchctl print "$service" >/dev/null 2>&1; do',
	"      attempts=$((attempts + 1))",
	"      sleep 0.1",
	"    done",
	'    set -- "$@" "$definition"',
	"  fi",
	"done",
	"start_programs() {",
	"  for definition do",
	'    launchctl bootstrap "$domain" "$definition" >/dev/null 2>&1 || true',
	"  done",
	"}",
	"trap 'start_programs \"$@\"' EXIT",
	'target_dir=$(dirname "$target_app")',
	'staged_parent=$(dirname "$staged_app")',
	'backup_app="$target_dir/.$(basename "$target_app").backup-$$"',
	'rm -rf "$backup_app"',
	'if [ -e "$target_app" ]; then',
	'  mv "$target_app" "$backup_app"',
	"fi",
	'if ! mv "$staged_app" "$target_app"; then',
	'  if [ -e "$backup_app" ]; then',
	'    mv "$backup_app" "$target_app" || true',
	"  fi",
	"  exit 1",
	"fi",
	'rm -rf "$backup_app"',
	'if [ "$staged_parent" != "$target_dir" ]; then',
	'  rmdir "$staged_parent" 2>/dev/null || rm -rf "$staged_parent" 2>/dev/null || true',
	"fi",
	'touch "$target_app" 2>/dev/null || true',
	"trap - EXIT",
	'start_programs "$@"',
	'if [ "$relaunch" = "1" ]; then',
	'  open "$target_app"',
	"fi",
].join("\n");

export const spawnDetachedSwapper = ({
	parentPid = process.pid,
	targetBundlePath,
	stagedBundlePath,
	relaunch,
	programDefinitions,
	env = process.env,
}: {
	parentPid?: number;
	targetBundlePath: string;
	stagedBundlePath: string;
	relaunch: boolean;
	programDefinitions: readonly string[];
	env?: NodeJS.ProcessEnv;
}): ChildProcess => {
	const child = spawn(
		"/bin/sh",
		[
			"-c",
			SWAP_SCRIPT,
			"pupa-install-update",
			String(parentPid),
			targetBundlePath,
			stagedBundlePath,
			relaunch ? "1" : "0",
			...programDefinitions,
		],
		{
			detached: true,
			stdio: "ignore",
			env,
		},
	);
	child.unref();
	return child;
};
