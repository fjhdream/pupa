import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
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
	ReleaseManifest,
	releaseArchiveName,
	releaseManifestName,
	releaseTargetForArch,
	resolveUpdateUrl,
} from "./release.ts";
import { updateResidents } from "./resident-machine.ts";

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

export type DesktopUpdater = {
	state(): UpdaterState;
	check(): Promise<CheckOutcome>;
	startSchedule(): void;
	markRelaunchOnQuit(): boolean;
	applyStagedOnExit(): boolean;
	stop(): void;
};

export type UpdateFetch = (
	url: URL,
	init: {
		headers: Record<string, string>;
		redirect: "manual";
		signal: AbortSignal;
	},
) => Promise<Response>;

export type DesktopUpdateOptions = {
	enabled?: boolean;
	currentVersion?: string;
	arch?: string;
	platform?: NodeJS.Platform;
	isPackaged?: boolean;
	execPath?: string;
	bundlePath?: string;
	updateUrl?: string;
	env?: NodeJS.ProcessEnv;
	ghCommand?: string;
	ghTimeoutMs?: number;
	fetch?: UpdateFetch;
	initialDelayMs?: number;
	intervalMs?: number;
	parentPid?: number;
};

const defaultInitialDelayMs = 10_000;
const defaultIntervalMs = 4 * 60 * 60 * 1000;
const defaultGhTimeoutMs = 3_000;
const defaultStallMs = 30_000;
const defaultRetryMs = 2_000;
const maxTriesWithoutProgress = 3;
const maxRedirects = 5;

const githubTokenPattern =
	/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g;
const bearerPattern = /Bearer\s+\S+/gi;

export const redactSecrets = (text: string, secret?: string): string => {
	let scrubbed = text;
	if (secret !== undefined && secret !== "") {
		scrubbed = scrubbed.split(secret).join("[redacted]");
	}
	return scrubbed
		.replace(githubTokenPattern, "[redacted]")
		.replace(bearerPattern, "Bearer [redacted]");
};

export const resolveGitHubToken = ({
	env = process.env,
	ghCommand = "gh",
	timeoutMs = defaultGhTimeoutMs,
}: {
	env?: NodeJS.ProcessEnv;
	ghCommand?: string;
	timeoutMs?: number;
} = {}): Promise<string | undefined> => {
	for (const key of [
		"PUPA_GITHUB_TOKEN",
		"GH_TOKEN",
		"GITHUB_TOKEN",
	] as const) {
		const candidate = env[key]?.trim() ?? "";
		if (candidate !== "") return Promise.resolve(candidate);
	}
	return new Promise((resolve) => {
		execFile(
			ghCommand,
			["auth", "token", "--hostname", "github.com"],
			{
				env,
				timeout: timeoutMs,
				killSignal: "SIGKILL",
				maxBuffer: 64 * 1024,
				encoding: "utf8",
			},
			(error, stdout) => {
				if (error !== null) {
					resolve(undefined);
					return;
				}
				const token = stdout.trim();
				resolve(token === "" ? undefined : token);
			},
		);
	});
};

const GitHubReleaseAsset = z.object({
	name: z.string().min(1),
	url: z.url({ protocol: /^https?$/ }),
	browser_download_url: z.url({ protocol: /^https?$/ }).optional(),
	size: z.number().int().nonnegative(),
	digest: z.string().nullable().optional(),
});

const GitHubRelease = z.object({
	tag_name: z.string().min(1),
	draft: z.boolean().optional(),
	assets: z.array(GitHubReleaseAsset),
});

type TokenState = {
	resolved: boolean;
	token: string | undefined;
};

function redirectError(cause: string) {
	return new Error(t("更新服务器重定向异常。", "Unexpected update redirect."), {
		cause,
	});
}

function invalidRelease() {
	return t("发布信息无效。", "Invalid release information.");
}

const isRedirectStatus = (status: number) =>
	status === 301 ||
	status === 302 ||
	status === 303 ||
	status === 307 ||
	status === 308;

const fetchWithRedirects = async (
	initialUrl: string,
	{
		headers,
		signal,
		stripAuthOnRedirect,
		fetchImpl,
	}: {
		headers: Record<string, string>;
		signal: AbortSignal;
		stripAuthOnRedirect: boolean;
		fetchImpl: UpdateFetch;
	},
): Promise<Response> => {
	let currentUrl = new URL(initialUrl);
	let currentHeaders = { ...headers };

	for (let hop = 0; hop <= maxRedirects; hop += 1) {
		const response = await fetchImpl(currentUrl, {
			headers: currentHeaders,
			redirect: "manual",
			signal,
		});
		if (!isRedirectStatus(response.status)) return response;
		const location = response.headers.get("location");
		await response.body?.cancel().catch(() => undefined);
		if (location === null || location === "") {
			throw redirectError("The redirect has no destination");
		}
		const nextUrl = new URL(location, currentUrl);
		if (nextUrl.protocol !== "https:" && nextUrl.protocol !== "http:") {
			throw redirectError(`Unsupported protocol ${nextUrl.protocol}`);
		}
		if (currentUrl.protocol === "https:" && nextUrl.protocol === "http:") {
			throw redirectError("The redirect switches from HTTPS to plain HTTP");
		}
		if (stripAuthOnRedirect || nextUrl.origin !== currentUrl.origin) {
			const {
				authorization: _authorization,
				Authorization: _Authorization,
				"x-github-api-version": _apiVersion,
				...kept
			} = currentHeaders;
			currentHeaders = kept;
		}
		currentUrl = nextUrl;
	}
	throw redirectError(`More than ${maxRedirects} redirects`);
};

const fetchGitHubResource = async (
	url: string,
	{
		publicUrl,
		accept,
		range,
		stripAuthOnRedirect,
		tokenState,
		resolveToken,
		fetchImpl,
		signal,
		userAgent,
	}: {
		publicUrl?: string;
		accept: string;
		range?: string;
		stripAuthOnRedirect: boolean;
		tokenState: TokenState;
		resolveToken: () => Promise<string | undefined>;
		fetchImpl: UpdateFetch;
		signal: AbortSignal;
		userAgent: string;
	},
): Promise<Response> => {
	const baseHeaders: Record<string, string> = {
		accept,
		"user-agent": userAgent,
		"x-github-api-version": "2022-11-28",
		...(range === undefined ? {} : { range }),
	};

	if (tokenState.token !== undefined) {
		return fetchWithRedirects(url, {
			headers: {
				...baseHeaders,
				authorization: `Bearer ${tokenState.token}`,
			},
			signal,
			stripAuthOnRedirect,
			fetchImpl,
		});
	}

	const first = await fetchWithRedirects(publicUrl ?? url, {
		headers: baseHeaders,
		signal,
		stripAuthOnRedirect,
		fetchImpl,
	});
	if (first.status !== 401 && first.status !== 404) return first;

	if (!tokenState.resolved) {
		tokenState.resolved = true;
		tokenState.token = await resolveToken();
	}
	if (tokenState.token === undefined) return first;

	await first.body?.cancel().catch(() => undefined);
	return fetchWithRedirects(url, {
		headers: {
			...baseHeaders,
			authorization: `Bearer ${tokenState.token}`,
		},
		signal,
		stripAuthOnRedirect,
		fetchImpl,
	});
};

/** Aborts when nothing refreshes it for `ms`, or when `signal` aborts. */
const stallSignal = (signal: AbortSignal, ms: number) => {
	const stalled = new AbortController();
	const timer = setTimeout(
		() =>
			stalled.abort(
				new Error(
					t(
						"更新服务器无响应，请稍后再试。",
						"Update server not responding. Try again later.",
					),
				),
			),
		ms,
	);
	return {
		signal: AbortSignal.any([signal, stalled.signal]),
		refresh: () => void timer.refresh(),
		clear: () => clearTimeout(timer),
	};
};

const sizeOf = (path: string) =>
	statSync(path, { throwIfNoEntry: false })?.size ?? 0;

/**
 * Requests the archive until the file at `path` holds `size` bytes. Each request
 * asks only for what the file still lacks, so an earlier download is continued.
 */
const downloadArchive = async ({
	request,
	path,
	size,
	signal,
	stallMs,
	retryMs,
	onBytes,
	onInterrupted,
}: {
	request: (
		range: string | undefined,
		signal: AbortSignal,
	) => Promise<Response>;
	path: string;
	size: number;
	signal: AbortSignal;
	stallMs: number;
	retryMs: number;
	onBytes: (received: number) => void;
	onInterrupted: (error: unknown, received: number) => void;
}): Promise<void> => {
	const append = async (start: number) => {
		const stall = stallSignal(signal, stallMs);
		try {
			const response = await request(
				start === 0 ? undefined : `bytes=${start}-`,
				stall.signal,
			);
			if (!response.ok || response.body === null) {
				await response.body?.cancel().catch(() => undefined);
				throw new Error(
					t(
						`更新包下载失败（HTTP ${response.status}）。`,
						`Download failed (HTTP ${response.status}).`,
					),
				);
			}
			const continued = response.status === 206;
			let received = continued ? start : 0;
			const file = await open(path, continued ? "a" : "w");
			try {
				for await (const chunk of response.body) {
					received += chunk.byteLength;
					if (received > size) {
						throw new UpdateVerificationError(
							"size-mismatch",
							`Received more than the expected ${size} bytes`,
						);
					}
					await file.appendFile(chunk);
					stall.refresh();
					onBytes(received);
				}
			} finally {
				await file.close();
			}
		} finally {
			stall.clear();
		}
	};

	let triesWithoutProgress = 0;
	let start = sizeOf(path);
	onBytes(start);
	while (start < size) {
		let failure: unknown;
		try {
			await append(start);
		} catch (error) {
			if (signal.aborted || error instanceof UpdateVerificationError) {
				throw error;
			}
			failure = error;
		}
		const received = sizeOf(path);
		if (received >= size) return;
		failure ??= new Error(
			t("更新包下载不完整。", "Incomplete update download."),
		);
		onInterrupted(failure, received);
		triesWithoutProgress = received > start ? 0 : triesWithoutProgress + 1;
		if (triesWithoutProgress === maxTriesWithoutProgress) throw failure;
		start = received;
		await delay(retryMs, undefined, { signal });
	}
};

const describeHttpStatus = (status: number, hadToken: boolean): string => {
	if (status === 401 || status === 404) {
		return hadToken
			? t(
					"没有可用版本，或令牌无权访问。",
					"No release found, or the token lacks access.",
				)
			: t(
					"无法访问更新。私有仓库请登录 gh 或设置 PUPA_GITHUB_TOKEN。",
					"Can’t access releases. If private, sign in with gh or set PUPA_GITHUB_TOKEN.",
				);
	}
	if (status === 403) {
		return t(
			"GitHub 拒绝访问，请检查令牌或稍后再试。",
			"GitHub denied access. Check the token or try again later.",
		);
	}
	return t(
		`检查更新失败（HTTP ${status}）。`,
		`Update check failed (HTTP ${status}).`,
	);
};

export const createDesktopUpdater = ({
	currentVersion,
	arch = process.arch,
	platform = process.platform,
	isPackaged,
	execPath = process.execPath,
	bundlePath,
	updateUrl,
	env = process.env,
	ghCommand = "gh",
	ghTimeoutMs = defaultGhTimeoutMs,
	fetch: fetchImpl = fetch,
	downloadDir,
	stallMs = defaultStallMs,
	retryMs = defaultRetryMs,
	initialDelayMs = defaultInitialDelayMs,
	intervalMs = defaultIntervalMs,
	parentPid = process.pid,
	log,
	onChange,
}: {
	currentVersion: string;
	arch?: string;
	platform?: NodeJS.Platform;
	isPackaged: boolean;
	execPath?: string;
	bundlePath?: string;
	updateUrl?: string;
	env?: NodeJS.ProcessEnv;
	ghCommand?: string;
	ghTimeoutMs?: number;
	fetch?: UpdateFetch;
	/** Holds an unfinished download, so that the next check continues it. */
	downloadDir: string;
	stallMs?: number;
	retryMs?: number;
	initialDelayMs?: number;
	intervalMs?: number;
	parentPid?: number;
	log: Logger;
	onChange?: (state: UpdaterState) => void;
}): DesktopUpdater => {
	let currentState: UpdaterState = { kind: "idle" };
	let inFlight: Promise<CheckOutcome> | undefined;
	let activeAbort: AbortController | undefined;
	let startupTimer: ReturnType<typeof setTimeout> | undefined;
	let periodicTimer: ReturnType<typeof setInterval> | undefined;
	let stopped = false;
	let swapSpawned = false;

	const transition = (next: UpdaterState) => {
		currentState = next;
		onChange?.(currentState);
	};

	const runSingleCheck = async (): Promise<CheckOutcome> => {
		const tokenState: TokenState = { resolved: false, token: undefined };
		const abort = new AbortController();
		activeAbort = abort;
		const metadata = stallSignal(abort.signal, stallMs);

		try {
			transition({ kind: "checking" });

			const parsedArch = ReleaseArch.safeParse(arch);
			const target = releaseTargetForArch(arch);
			if (!parsedArch.success || target === undefined) {
				const message = t(
					`${arch} 不支持自动更新。`,
					`No automatic updates for ${arch}.`,
				);
				transition({ kind: "error", message });
				return { kind: "error", message };
			}

			const normalizedCurrent = normalizeReleaseVersion(currentVersion);
			if (normalizedCurrent === undefined) {
				const message = t(
					`当前版本号无效（${currentVersion}）。`,
					`Invalid app version (${currentVersion}).`,
				);
				transition({ kind: "error", message });
				return { kind: "error", message };
			}

			const parsedUrl =
				updateUrl !== undefined
					? parseUpdateUrl(updateUrl)
					: resolveUpdateUrl(env);
			if (!parsedUrl.ok) {
				transition({ kind: "error", message: parsedUrl.message });
				return { kind: "error", message: parsedUrl.message };
			}

			const resolveToken = () =>
				resolveGitHubToken({ env, ghCommand, timeoutMs: ghTimeoutMs });
			const userAgent = `Pupa/${normalizedCurrent}`;

			const releaseResponse = await fetchGitHubResource(parsedUrl.url, {
				accept: "application/vnd.github+json",
				stripAuthOnRedirect: false,
				tokenState,
				resolveToken,
				fetchImpl,
				signal: metadata.signal,
				userAgent,
			});

			if (!releaseResponse.ok) {
				await releaseResponse.body?.cancel().catch(() => undefined);
				const message = describeHttpStatus(
					releaseResponse.status,
					tokenState.token !== undefined,
				);
				log.warn("desktop.update_check_failed", {
					status: releaseResponse.status,
				});
				transition({ kind: "error", message });
				return { kind: "error", message };
			}

			const parsedRelease = GitHubRelease.safeParse(
				await releaseResponse.json(),
			);
			if (!parsedRelease.success || parsedRelease.data.draft === true) {
				const message = invalidRelease();
				log.error("desktop.update_invalid_release", {});
				transition({ kind: "error", message });
				return { kind: "error", message };
			}

			const release = parsedRelease.data;
			const candidateVersion = normalizeReleaseVersion(release.tag_name);
			if (candidateVersion === undefined) {
				const message = invalidRelease();
				log.error("desktop.update_invalid_tag", { tag: release.tag_name });
				transition({ kind: "error", message });
				return { kind: "error", message };
			}

			if (!isNewerVersion(normalizedCurrent, candidateVersion)) {
				log.info("desktop.update_up_to_date", {
					currentVersion: normalizedCurrent,
					latestVersion: candidateVersion,
				});
				rmSync(downloadDir, { recursive: true, force: true });
				transition({ kind: "idle" });
				return { kind: "up-to-date", currentVersion: normalizedCurrent };
			}

			const replaceability = checkBundleReplaceable({
				platform,
				isPackaged,
				execPath,
				bundlePathOverride: bundlePath,
			});
			if (!replaceability.ok) {
				log.warn("desktop.update_not_replaceable", {
					reason: replaceability.reason,
					version: candidateVersion,
				});
				transition({ kind: "error", message: replaceability.message });
				return { kind: "error", message: replaceability.message };
			}

			const manifestGitHubAsset = release.assets.find(
				(asset) => asset.name === releaseManifestName,
			);
			const expectedArchiveName = releaseArchiveName(
				candidateVersion,
				parsedArch.data,
			);
			const archiveGitHubAsset = release.assets.find(
				(asset) => asset.name === expectedArchiveName,
			);
			if (
				manifestGitHubAsset === undefined ||
				archiveGitHubAsset === undefined
			) {
				const message = invalidRelease();
				log.error("desktop.update_missing_assets", {
					version: candidateVersion,
					target,
				});
				transition({ kind: "error", message });
				return { kind: "error", message };
			}

			transition({
				kind: "downloading",
				version: candidateVersion,
				percent: 0,
			});
			metadata.refresh();

			const manifestResponse = await fetchGitHubResource(
				manifestGitHubAsset.url,
				{
					publicUrl: manifestGitHubAsset.browser_download_url,
					accept: "application/octet-stream",
					stripAuthOnRedirect: true,
					tokenState,
					resolveToken,
					fetchImpl,
					signal: metadata.signal,
					userAgent,
				},
			);
			if (!manifestResponse.ok) {
				await manifestResponse.body?.cancel().catch(() => undefined);
				throw new Error(
					t(
						`更新包下载失败（HTTP ${manifestResponse.status}）。`,
						`Download failed (HTTP ${manifestResponse.status}).`,
					),
				);
			}
			const parsedManifest = ReleaseManifest.safeParse(
				await manifestResponse.json(),
			);
			if (!parsedManifest.success) {
				throw new Error(invalidRelease(), {
					cause: `${releaseManifestName} failed validation`,
				});
			}
			const manifest = parsedManifest.data;
			if (manifest.version !== candidateVersion) {
				throw new Error(invalidRelease(), {
					cause: `${releaseManifestName} lists version ${manifest.version}, the tag is ${candidateVersion}`,
				});
			}
			const expectedAsset = manifest.assets[target];
			if (expectedAsset === undefined) {
				throw new Error(invalidRelease(), {
					cause: `${releaseManifestName} has no update for ${target}`,
				});
			}
			if (archiveGitHubAsset.size !== expectedAsset.size) {
				throw new UpdateVerificationError(
					"size-mismatch",
					"The GitHub asset size differs from pupa-release.json",
				);
			}
			const githubDigest = parseGitHubSha256Digest(archiveGitHubAsset.digest);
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

			metadata.clear();
			const zipName = `${expectedAsset.sha256}.zip`;
			const zipPath = join(downloadDir, zipName);
			mkdirSync(downloadDir, { recursive: true });
			for (const name of readdirSync(downloadDir)) {
				if (name !== zipName) {
					rmSync(join(downloadDir, name), { recursive: true, force: true });
				}
			}
			log.info("desktop.update_downloading", {
				version: candidateVersion,
				received: sizeOf(zipPath),
				size: expectedAsset.size,
			});
			try {
				await downloadArchive({
					request: (range, signal) =>
						fetchGitHubResource(archiveGitHubAsset.url, {
							publicUrl: archiveGitHubAsset.browser_download_url,
							accept: "application/octet-stream",
							range,
							stripAuthOnRedirect: true,
							tokenState,
							resolveToken,
							fetchImpl,
							signal,
							userAgent,
						}),
					path: zipPath,
					size: expectedAsset.size,
					signal: abort.signal,
					stallMs,
					retryMs,
					onBytes: (received) => {
						const percent = Math.floor((received / expectedAsset.size) * 100);
						if (
							currentState.kind === "downloading" &&
							currentState.percent !== percent
						) {
							transition({ ...currentState, percent });
						}
					},
					onInterrupted: (error, received) =>
						log.warn("desktop.update_download_interrupted", {
							version: candidateVersion,
							received,
							message: redactSecrets(
								error instanceof Error ? error.message : String(error),
								tokenState.token,
							),
						}),
				});

				const staged = await stageVerifiedUpdate({
					zipPath,
					expectedAsset,
					githubDigest: archiveGitHubAsset.digest,
					targetVersion: candidateVersion,
					targetBundlePath: replaceability.bundlePath,
				});

				if (stopped || abort.signal.aborted) {
					rmSync(staged.stagingDir, { recursive: true, force: true });
					return {
						kind: "error",
						message: t("更新已取消。", "Update canceled."),
					};
				}

				transition({
					kind: "ready",
					version: candidateVersion,
					targetBundlePath: replaceability.bundlePath,
					stagedBundlePath: staged.stagedBundlePath,
					relaunchOnQuit: false,
				});
				log.info("desktop.update_staged", { version: candidateVersion });
				rmSync(downloadDir, { recursive: true, force: true });
				return { kind: "ready", version: candidateVersion };
			} catch (error) {
				if (error instanceof UpdateVerificationError) {
					rmSync(zipPath, { force: true });
				}
				throw error;
			}
		} catch (error) {
			if (stopped || abort.signal.aborted) {
				if (currentState.kind !== "ready") {
					transition({ kind: "idle" });
				}
				return {
					kind: "error",
					message: t("更新已取消。", "Update canceled."),
				};
			}
			const rawMessage =
				error instanceof Error
					? error.message
					: t("检查更新失败", "Update check failed");
			const safeMessage = redactSecrets(rawMessage, tokenState.token);
			log.error("desktop.update_failed", {
				error: {
					name: error instanceof Error ? error.name : "Error",
					message: safeMessage,
				},
				...(error instanceof Error &&
					error.cause !== undefined && {
						cause: redactSecrets(String(error.cause), tokenState.token),
					}),
			});
			transition({ kind: "error", message: safeMessage });
			return { kind: "error", message: safeMessage };
		} finally {
			metadata.clear();
			if (activeAbort === abort) activeAbort = undefined;
		}
	};

	const check = (): Promise<CheckOutcome> => {
		if (stopped) {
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
		if (inFlight !== undefined) return inFlight;
		const promise = runSingleCheck().finally(() => {
			if (inFlight === promise) inFlight = undefined;
		});
		inFlight = promise;
		return promise;
	};

	const startSchedule = () => {
		if (stopped || startupTimer !== undefined || periodicTimer !== undefined) {
			return;
		}
		startupTimer = setTimeout(() => {
			startupTimer = undefined;
			if (!stopped) void check();
		}, initialDelayMs);
		startupTimer.unref();

		periodicTimer = setInterval(() => {
			if (!stopped) void check();
		}, intervalMs);
		periodicTimer.unref();
	};

	const markRelaunchOnQuit = (): boolean => {
		if (currentState.kind !== "ready") return false;
		if (!existsSync(currentState.stagedBundlePath)) {
			transition({ kind: "idle" });
			return false;
		}
		if (!currentState.relaunchOnQuit) {
			transition({ ...currentState, relaunchOnQuit: true });
		}
		return true;
	};

	const applyStagedOnExit = (): boolean => {
		if (swapSpawned || currentState.kind !== "ready") return false;
		if (!existsSync(currentState.stagedBundlePath)) {
			rmSync(dirname(currentState.stagedBundlePath), {
				recursive: true,
				force: true,
			});
			return false;
		}
		swapSpawned = true;
		spawnDetachedSwapper({
			parentPid,
			targetBundlePath: currentState.targetBundlePath,
			stagedBundlePath: currentState.stagedBundlePath,
			relaunch: currentState.relaunchOnQuit,
			programDefinitions: updateResidents(
				currentState.targetBundlePath,
				currentState.version,
			),
			env,
		});
		log.info("desktop.update_installing", {
			version: currentState.version,
			relaunch: currentState.relaunchOnQuit,
		});
		return true;
	};

	const stop = () => {
		stopped = true;
		if (startupTimer !== undefined) {
			clearTimeout(startupTimer);
			startupTimer = undefined;
		}
		if (periodicTimer !== undefined) {
			clearInterval(periodicTimer);
			periodicTimer = undefined;
		}
		activeAbort?.abort();
	};

	return {
		state: () => currentState,
		check,
		startSchedule,
		markRelaunchOnQuit,
		applyStagedOnExit,
		stop,
	};
};
