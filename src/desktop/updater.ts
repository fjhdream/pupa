import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Logger } from "../runtime/log.ts";
import {
	checkBundleReplaceable,
	spawnDetachedSwapper,
	stageVerifiedUpdate,
	UpdateVerificationError,
} from "./install-update.ts";
import { t } from "./language.ts";
import {
	isNewerVersion,
	normalizeReleaseVersion,
	parseGitHubSha256Digest,
	parseUpdateUrl,
	ReleaseArch,
	type ReleaseAsset,
	ReleaseManifest,
	type ReleaseTarget,
	releaseArchiveName,
	releaseManifestName,
	releaseTargetForArch,
	resolveUpdateUrl,
} from "./release.ts";
import { updateResidents } from "./resident-machine.ts";
import { downloadArchive, sizeOf, stallSignal } from "./update-download.ts";
import {
	createGitHubClient,
	describeHttpStatus,
	GitHubRelease,
	type GitHubReleaseAsset,
	resolveGitHubToken,
	type UpdateFetch,
} from "./update-github.ts";

export type UpdaterState =
	| { readonly kind: "idle" }
	| { readonly kind: "checking" }
	| {
			readonly kind: "downloading";
			readonly version: string;
			readonly percent: number;
	  }
	| {
			readonly kind: "ready";
			readonly version: string;
			readonly targetBundlePath: string;
			readonly stagedBundlePath: string;
			readonly relaunchOnQuit: boolean;
	  }
	| { readonly kind: "error"; readonly message: string };

export type CheckOutcome =
	| { readonly kind: "up-to-date"; readonly currentVersion: string }
	| { readonly kind: "ready"; readonly version: string }
	| { readonly kind: "error"; readonly message: string };

export interface DesktopUpdater {
	state(): UpdaterState;
	check(): Promise<CheckOutcome>;
	startSchedule(): void;
	markRelaunchOnQuit(): boolean;
	applyStagedOnExit(): boolean;
	stop(): void;
}

export interface DesktopUpdaterOptions {
	currentVersion: string;
	arch?: string;
	platform?: NodeJS.Platform;
	isPackaged: boolean;
	bundlePath?: string;
	updateUrl?: string;
	env?: NodeJS.ProcessEnv;
	ghCommand?: string;
	fetch?: UpdateFetch;
	/** Holds an unfinished download, so that the next check continues it. */
	downloadDir: string;
	stallMs?: number;
	retryMs?: number;
	initialDelayMs?: number;
	parentPid?: number;
	log: Logger;
	onChange?: (state: UpdaterState) => void;
}

const defaultInitialDelayMs = 10_000;
const intervalMs = 4 * 60 * 60 * 1000;
const defaultStallMs = 30_000;
const defaultRetryMs = 2_000;

function invalidRelease() {
	return t("发布信息无效。", "Invalid release information.");
}

/** What the manifest says about the archive, once both sources agree on it. */
async function expectedArchive(
	manifestResponse: Response,
	{
		version,
		target,
		archive,
	}: { version: string; target: ReleaseTarget; archive: GitHubReleaseAsset },
): Promise<ReleaseAsset> {
	if (!manifestResponse.ok) {
		await manifestResponse.body?.cancel().catch(() => undefined);
		throw new Error(
			t(
				`更新包下载失败（HTTP ${manifestResponse.status}）。`,
				`Download failed (HTTP ${manifestResponse.status}).`,
			),
		);
	}
	const parsed = ReleaseManifest.safeParse(await manifestResponse.json());
	if (!parsed.success) {
		throw new Error(invalidRelease(), {
			cause: `${releaseManifestName} failed validation`,
		});
	}
	const manifest = parsed.data;
	if (manifest.version !== version) {
		throw new Error(invalidRelease(), {
			cause: `${releaseManifestName} lists version ${manifest.version}, the tag is ${version}`,
		});
	}
	const expectedAsset = manifest.assets[target];
	if (expectedAsset === undefined) {
		throw new Error(invalidRelease(), {
			cause: `${releaseManifestName} has no update for ${target}`,
		});
	}
	if (archive.size !== expectedAsset.size) {
		throw new UpdateVerificationError(
			"size-mismatch",
			"The GitHub asset size differs from pupa-release.json",
		);
	}
	const githubDigest = parseGitHubSha256Digest(archive.digest);
	if (githubDigest.kind === "invalid") {
		throw new UpdateVerificationError(
			"invalid-digest",
			"The GitHub asset digest is malformed",
		);
	}
	if (
		githubDigest.kind === "sha256" &&
		githubDigest.sha256 !== expectedAsset.sha256
	) {
		throw new UpdateVerificationError(
			"digest-mismatch",
			"The GitHub asset SHA-256 differs from pupa-release.json",
		);
	}
	return expectedAsset;
}

export function createDesktopUpdater({
	currentVersion,
	arch = process.arch,
	platform = process.platform,
	isPackaged,
	bundlePath,
	updateUrl,
	env = process.env,
	ghCommand,
	fetch: fetchImpl = fetch,
	downloadDir,
	stallMs = defaultStallMs,
	retryMs = defaultRetryMs,
	initialDelayMs = defaultInitialDelayMs,
	parentPid = process.pid,
	log,
	onChange,
}: DesktopUpdaterOptions): DesktopUpdater {
	let currentState: UpdaterState = { kind: "idle" };
	let inFlight: Promise<CheckOutcome> | undefined;
	let startupTimer: ReturnType<typeof setTimeout> | undefined;
	let periodicTimer: ReturnType<typeof setInterval> | undefined;
	const stopping = new AbortController();

	function transition(next: UpdaterState) {
		currentState = next;
		onChange?.(currentState);
	}

	function fail(message: string): CheckOutcome {
		transition({ kind: "error", message });
		return { kind: "error", message };
	}

	async function downloadAndStage({
		github,
		version,
		archive,
		expected,
		targetBundlePath,
	}: {
		github: ReturnType<typeof createGitHubClient>;
		version: string;
		archive: GitHubReleaseAsset;
		expected: ReleaseAsset;
		targetBundlePath: string;
	}): Promise<string> {
		const zipName = `${expected.sha256}.zip`;
		const zipPath = join(downloadDir, zipName);
		mkdirSync(downloadDir, { recursive: true });
		for (const name of readdirSync(downloadDir)) {
			if (name !== zipName) {
				rmSync(join(downloadDir, name), { recursive: true, force: true });
			}
		}
		log.info("desktop.update_downloading", {
			version,
			received: sizeOf(zipPath),
			size: expected.size,
		});
		try {
			await downloadArchive({
				request: (range, signal) => github.download(archive, signal, range),
				path: zipPath,
				size: expected.size,
				signal: stopping.signal,
				stallMs,
				retryMs,
				onBytes: (received) => {
					const percent = Math.floor((received / expected.size) * 100);
					if (
						currentState.kind === "downloading" &&
						currentState.percent !== percent
					) {
						transition({ ...currentState, percent });
					}
				},
				onInterrupted: (error, received) =>
					log.warn("desktop.update_download_interrupted", {
						version,
						received,
						message: github.redact(
							error instanceof Error ? error.message : String(error),
						),
					}),
			});
			const { stagedBundlePath } = await stageVerifiedUpdate({
				zipPath,
				expectedAsset: expected,
				githubDigest: archive.digest,
				targetVersion: version,
				targetBundlePath,
			});
			return stagedBundlePath;
		} catch (error) {
			if (error instanceof UpdateVerificationError) {
				rmSync(zipPath, { force: true });
			}
			throw error;
		}
	}

	async function runSingleCheck(): Promise<CheckOutcome> {
		transition({ kind: "checking" });

		const parsedArch = ReleaseArch.safeParse(arch);
		const target = releaseTargetForArch(arch);
		if (!parsedArch.success || target === undefined) {
			return fail(
				t(`${arch} 不支持自动更新。`, `No automatic updates for ${arch}.`),
			);
		}
		const normalizedCurrent = normalizeReleaseVersion(currentVersion);
		if (normalizedCurrent === undefined) {
			return fail(
				t(
					`当前版本号无效（${currentVersion}）。`,
					`Invalid app version (${currentVersion}).`,
				),
			);
		}
		const parsedUrl =
			updateUrl !== undefined
				? parseUpdateUrl(updateUrl)
				: resolveUpdateUrl(env);
		if (!parsedUrl.ok) return fail(parsedUrl.message);

		const github = createGitHubClient({
			fetch: fetchImpl,
			resolveToken: () => resolveGitHubToken({ env, ghCommand }),
			userAgent: `Pupa/${normalizedCurrent}`,
		});
		const metadata = stallSignal(stopping.signal, stallMs);
		try {
			const releaseResponse = await github.release(
				parsedUrl.url,
				metadata.signal,
			);
			if (!releaseResponse.ok) {
				await releaseResponse.body?.cancel().catch(() => undefined);
				log.warn("desktop.update_check_failed", {
					status: releaseResponse.status,
				});
				return fail(
					describeHttpStatus(releaseResponse.status, github.hasToken()),
				);
			}

			const parsedRelease = GitHubRelease.safeParse(
				await releaseResponse.json(),
			);
			if (!parsedRelease.success || parsedRelease.data.draft === true) {
				log.error("desktop.update_invalid_release", {});
				return fail(invalidRelease());
			}

			const release = parsedRelease.data;
			const version = normalizeReleaseVersion(release.tag_name);
			if (version === undefined) {
				log.error("desktop.update_invalid_tag", { tag: release.tag_name });
				return fail(invalidRelease());
			}

			if (!isNewerVersion(normalizedCurrent, version)) {
				log.info("desktop.update_up_to_date", {
					currentVersion: normalizedCurrent,
					latestVersion: version,
				});
				rmSync(downloadDir, { recursive: true, force: true });
				transition({ kind: "idle" });
				return { kind: "up-to-date", currentVersion: normalizedCurrent };
			}

			const bundle = checkBundleReplaceable({
				platform,
				isPackaged,
				bundlePathOverride: bundlePath,
			});
			if (!bundle.ok) {
				log.warn("desktop.update_not_replaceable", {
					reason: bundle.reason,
					version,
				});
				return fail(bundle.message);
			}

			const archiveName = releaseArchiveName(version, parsedArch.data);
			const manifest = release.assets.find(
				(asset) => asset.name === releaseManifestName,
			);
			const archive = release.assets.find(
				(asset) => asset.name === archiveName,
			);
			if (manifest === undefined || archive === undefined) {
				log.error("desktop.update_missing_assets", { version, target });
				return fail(invalidRelease());
			}

			transition({ kind: "downloading", version, percent: 0 });
			metadata.refresh();
			const expected = await expectedArchive(
				await github.download(manifest, metadata.signal),
				{ version, target, archive },
			);
			metadata.clear();

			const stagedBundlePath = await downloadAndStage({
				github,
				version,
				archive,
				expected,
				targetBundlePath: bundle.bundlePath,
			});
			if (stopping.signal.aborted) {
				rmSync(dirname(stagedBundlePath), { recursive: true, force: true });
				throw stopping.signal.reason;
			}
			rmSync(downloadDir, { recursive: true, force: true });
			log.info("desktop.update_staged", { version });
			transition({
				kind: "ready",
				version,
				targetBundlePath: bundle.bundlePath,
				stagedBundlePath,
				relaunchOnQuit: false,
			});
			return { kind: "ready", version };
		} catch (error) {
			if (stopping.signal.aborted) {
				transition({ kind: "idle" });
				return {
					kind: "error",
					message: t("更新已取消。", "Update canceled."),
				};
			}
			const message = github.redact(
				error instanceof Error
					? error.message
					: t("检查更新失败", "Update check failed"),
			);
			log.error("desktop.update_failed", {
				error: {
					name: error instanceof Error ? error.name : "Error",
					message,
				},
				...(error instanceof Error &&
					error.cause !== undefined && {
						cause: github.redact(String(error.cause)),
					}),
			});
			return fail(message);
		} finally {
			metadata.clear();
		}
	}

	function check(): Promise<CheckOutcome> {
		if (stopping.signal.aborted) {
			return Promise.resolve({
				kind: "error",
				message: t("Pupa 正在退出。", "Pupa is quitting."),
			});
		}
		if (currentState.kind === "ready") {
			if (existsSync(currentState.stagedBundlePath)) {
				return Promise.resolve({
					kind: "ready",
					version: currentState.version,
				});
			}
			transition({ kind: "idle" });
		}
		inFlight ??= runSingleCheck().finally(() => {
			inFlight = undefined;
		});
		return inFlight;
	}

	function startSchedule() {
		if (stopping.signal.aborted || periodicTimer !== undefined) return;
		startupTimer = setTimeout(() => void check(), initialDelayMs);
		startupTimer.unref();
		periodicTimer = setInterval(() => void check(), intervalMs);
		periodicTimer.unref();
	}

	function markRelaunchOnQuit(): boolean {
		if (currentState.kind !== "ready") return false;
		if (!existsSync(currentState.stagedBundlePath)) {
			transition({ kind: "idle" });
			return false;
		}
		if (!currentState.relaunchOnQuit) {
			transition({ ...currentState, relaunchOnQuit: true });
		}
		return true;
	}

	function applyStagedOnExit(): boolean {
		if (currentState.kind !== "ready") return false;
		const { version, targetBundlePath, stagedBundlePath, relaunchOnQuit } =
			currentState;
		// From here on the staged copy belongs to the swapper.
		currentState = { kind: "idle" };
		if (!existsSync(stagedBundlePath)) {
			rmSync(dirname(stagedBundlePath), { recursive: true, force: true });
			return false;
		}
		spawnDetachedSwapper({
			parentPid,
			targetBundlePath,
			stagedBundlePath,
			relaunch: relaunchOnQuit,
			programDefinitions: updateResidents(targetBundlePath, version),
			env,
		});
		log.info("desktop.update_installing", {
			version,
			relaunch: relaunchOnQuit,
		});
		return true;
	}

	function stop() {
		clearTimeout(startupTimer);
		clearInterval(periodicTimer);
		stopping.abort();
	}

	return {
		state: () => currentState,
		check,
		startSchedule,
		markRelaunchOnQuit,
		applyStagedOnExit,
		stop,
	};
}
