import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
	type ReleaseAsset,
	ReleaseManifest,
	releaseArchiveName,
	releaseManifestName,
	releaseTargetForArch,
	resolveUpdateUrl,
} from "./release.ts";

export type UpdaterState =
	| { readonly kind: "idle" }
	| { readonly kind: "checking" }
	| { readonly kind: "downloading"; readonly version: string }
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
	fetch?: typeof fetch;
	initialDelayMs?: number;
	intervalMs?: number;
	parentPid?: number;
};

const defaultInitialDelayMs = 10_000;
const defaultIntervalMs = 4 * 60 * 60 * 1000;
const defaultGhTimeoutMs = 3_000;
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
type GitHubAsset = z.infer<typeof GitHubReleaseAsset>;

const GitHubRelease = z.object({
	tag_name: z.string().min(1),
	draft: z.boolean().optional(),
	assets: z.array(GitHubReleaseAsset),
});

type TokenState = {
	resolved: boolean;
	token: string | undefined;
};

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
		fetchImpl: typeof fetch;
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
			throw new Error(
				t(
					"更新服务器返回了缺少目标地址的重定向。",
					"The update server redirected the request without a destination.",
				),
			);
		}
		const nextUrl = new URL(location, currentUrl);
		if (nextUrl.protocol !== "https:" && nextUrl.protocol !== "http:") {
			throw new Error(
				t(
					"更新重定向地址使用了不支持的协议。",
					"The update redirect uses an unsupported protocol.",
				),
			);
		}
		if (currentUrl.protocol === "https:" && nextUrl.protocol === "http:") {
			throw new Error(
				t(
					"拒绝从 HTTPS 降级到明文 HTTP 的更新重定向。",
					"The update redirect was blocked because it would switch from HTTPS to plain HTTP.",
				),
			);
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
	throw new Error(
		t(
			"更新请求重定向次数过多。",
			"Too many redirects during the update request.",
		),
	);
};

const fetchGitHubResource = async (
	url: string,
	{
		publicUrl,
		accept,
		stripAuthOnRedirect,
		tokenState,
		resolveToken,
		fetchImpl,
		signal,
		userAgent,
	}: {
		publicUrl?: string;
		accept: string;
		stripAuthOnRedirect: boolean;
		tokenState: TokenState;
		resolveToken: () => Promise<string | undefined>;
		fetchImpl: typeof fetch;
		signal: AbortSignal;
		userAgent: string;
	},
): Promise<Response> => {
	const baseHeaders: Record<string, string> = {
		accept,
		"user-agent": userAgent,
		"x-github-api-version": "2022-11-28",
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

const streamVerifiedArchive = async ({
	response,
	destinationPath,
	expectedAsset,
	signal,
}: {
	response: Response;
	destinationPath: string;
	expectedAsset: ReleaseAsset;
	signal: AbortSignal;
}): Promise<void> => {
	if (response.body === null) {
		throw new Error(
			t("下载更新包时响应内容为空。", "The update download was empty."),
		);
	}
	const hash = createHash("sha256");
	let bytesRead = 0;
	const writer = createWriteStream(destinationPath);
	const reader = response.body.getReader();
	let completed = false;
	try {
		while (true) {
			if (signal.aborted) {
				throw new Error(t("更新已取消。", "Update canceled."));
			}
			const { done, value } = await reader.read();
			if (done) break;
			if (value.byteLength === 0) continue;
			bytesRead += value.byteLength;
			if (bytesRead > expectedAsset.size) {
				await reader.cancel().catch(() => undefined);
				throw new UpdateVerificationError(
					"size-mismatch",
					t(
						`下载的更新包超出了预期大小（${expectedAsset.size} 字节）。`,
						`The update exceeded its expected size of ${expectedAsset.size} bytes.`,
					),
				);
			}
			hash.update(value);
			if (!writer.write(value)) {
				await new Promise<void>((resolveDrain, rejectDrain) => {
					const onError = (error: Error) => {
						writer.off("drain", onDrain);
						rejectDrain(error);
					};
					const onDrain = () => {
						writer.off("error", onError);
						resolveDrain();
					};
					writer.once("error", onError);
					writer.once("drain", onDrain);
				});
			}
		}
		await new Promise<void>((resolveClose, rejectClose) => {
			writer.once("error", rejectClose);
			writer.end(() => resolveClose());
		});
		completed = true;
	} finally {
		reader.releaseLock();
		if (!completed) {
			writer.destroy();
			rmSync(destinationPath, { force: true });
		}
	}

	if (bytesRead !== expectedAsset.size) {
		throw new UpdateVerificationError(
			"size-mismatch",
			t(
				`更新包大小不匹配（预期 ${expectedAsset.size} 字节，实际 ${bytesRead} 字节）。`,
				`The update size was incorrect. Expected ${expectedAsset.size} bytes and received ${bytesRead}.`,
			),
		);
	}
	const actualSha256 = hash.digest("hex");
	if (actualSha256 !== expectedAsset.sha256) {
		throw new UpdateVerificationError(
			"sha256-mismatch",
			t(
				"更新包 SHA-256 校验未通过。",
				"The update failed SHA-256 verification.",
			),
		);
	}
};

const downloadVerifiedArchive = async ({
	asset,
	destinationPath,
	expectedAsset,
	tokenState,
	resolveToken,
	fetchImpl,
	signal,
	userAgent,
}: {
	asset: GitHubAsset;
	destinationPath: string;
	expectedAsset: ReleaseAsset;
	tokenState: TokenState;
	resolveToken: () => Promise<string | undefined>;
	fetchImpl: typeof fetch;
	signal: AbortSignal;
	userAgent: string;
}): Promise<void> => {
	const response = await fetchGitHubResource(asset.url, {
		publicUrl: asset.browser_download_url,
		accept: "application/octet-stream",
		stripAuthOnRedirect: true,
		tokenState,
		resolveToken,
		fetchImpl,
		signal,
		userAgent,
	});
	if (!response.ok) {
		await response.body?.cancel().catch(() => undefined);
		throw new Error(
			t(
				`下载更新包失败（HTTP ${response.status}）。`,
				`Could not download the update (HTTP ${response.status}).`,
			),
		);
	}
	await streamVerifiedArchive({
		response,
		destinationPath,
		expectedAsset,
		signal,
	});
};

const describeHttpStatus = (status: number, hadToken: boolean): string => {
	if (status === 401 || status === 404) {
		return hadToken
			? t(
					"找不到可用的发布版本，或当前 GitHub 令牌无权访问发布仓库。",
					"No release was found, or your GitHub token lacks access to the repository.",
				)
			: t(
					"无法访问发布仓库。若仓库为私有，请先登录 gh CLI 或配置 PUPA_GITHUB_TOKEN。",
					"Cannot access the release repository. For private repositories, sign in with the gh CLI or set PUPA_GITHUB_TOKEN.",
				);
	}
	if (status === 403) {
		return t(
			"GitHub API 访问受限或令牌权限不足，请稍后再试。",
			"GitHub limited access or the token lacks permission. Try again later.",
		);
	}
	return t(
		`查询更新失败（HTTP ${status}）。`,
		`Could not check for updates (HTTP ${status}).`,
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
	fetch?: typeof fetch;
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

		try {
			transition({ kind: "checking" });

			const parsedArch = ReleaseArch.safeParse(arch);
			const target = releaseTargetForArch(arch);
			if (!parsedArch.success || target === undefined) {
				const message = t(
					`当前架构（${arch}）不支持自动更新。`,
					`Automatic updates are unavailable for ${arch}.`,
				);
				transition({ kind: "error", message });
				return { kind: "error", message };
			}

			const normalizedCurrent = normalizeReleaseVersion(currentVersion);
			if (normalizedCurrent === undefined) {
				const message = t(
					`当前应用版本号（${currentVersion}）无效。`,
					`The current app version (${currentVersion}) is invalid.`,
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
				signal: abort.signal,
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
				const message = t(
					"收到的 GitHub Release 元数据格式无效。",
					"The GitHub release metadata is invalid.",
				);
				log.error("desktop.update_invalid_release", {});
				transition({ kind: "error", message });
				return { kind: "error", message };
			}

			const release = parsedRelease.data;
			const candidateVersion = normalizeReleaseVersion(release.tag_name);
			if (candidateVersion === undefined) {
				const message = t(
					`最新发布标签（${release.tag_name}）不是有效的 SemVer 版本号。`,
					`The latest release tag (${release.tag_name}) is not a valid semantic version.`,
				);
				log.error("desktop.update_invalid_tag", { tag: release.tag_name });
				transition({ kind: "error", message });
				return { kind: "error", message };
			}

			if (!isNewerVersion(normalizedCurrent, candidateVersion)) {
				log.info("desktop.update_up_to_date", {
					currentVersion: normalizedCurrent,
					latestVersion: candidateVersion,
				});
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
				const message = t(
					`发布 v${candidateVersion} 缺少 ${expectedArchiveName} 或 ${releaseManifestName}。`,
					`Release v${candidateVersion} is missing ${expectedArchiveName} or ${releaseManifestName}.`,
				);
				log.error("desktop.update_missing_assets", {
					version: candidateVersion,
					target,
				});
				transition({ kind: "error", message });
				return { kind: "error", message };
			}

			transition({ kind: "downloading", version: candidateVersion });

			const manifestResponse = await fetchGitHubResource(
				manifestGitHubAsset.url,
				{
					publicUrl: manifestGitHubAsset.browser_download_url,
					accept: "application/octet-stream",
					stripAuthOnRedirect: true,
					tokenState,
					resolveToken,
					fetchImpl,
					signal: abort.signal,
					userAgent,
				},
			);
			if (!manifestResponse.ok) {
				await manifestResponse.body?.cancel().catch(() => undefined);
				throw new Error(
					t(
						`下载 ${releaseManifestName} 失败（HTTP ${manifestResponse.status}）。`,
						`Could not download ${releaseManifestName} (HTTP ${manifestResponse.status}).`,
					),
				);
			}
			const parsedManifest = ReleaseManifest.safeParse(
				await manifestResponse.json(),
			);
			if (!parsedManifest.success) {
				throw new Error(
					t(
						`${releaseManifestName} 校验未通过。`,
						`${releaseManifestName} failed validation.`,
					),
				);
			}
			const manifest = parsedManifest.data;
			if (manifest.version !== candidateVersion) {
				throw new Error(
					t(
						`${releaseManifestName} 版本（${manifest.version}）与标签（${candidateVersion}）不一致。`,
						`${releaseManifestName} lists version ${manifest.version}, which differs from the tag ${candidateVersion}.`,
					),
				);
			}
			const expectedAsset = manifest.assets[target];
			if (expectedAsset === undefined) {
				throw new Error(
					t(
						`${releaseManifestName} 中没有 ${target} 架构的更新包。`,
						`${releaseManifestName} has no update for ${target}.`,
					),
				);
			}
			if (archiveGitHubAsset.size !== expectedAsset.size) {
				throw new UpdateVerificationError(
					"size-mismatch",
					t(
						"GitHub 资产大小与 pupa-release.json 不一致。",
						"The GitHub asset size differs from pupa-release.json.",
					),
				);
			}
			const githubDigest = parseGitHubSha256Digest(archiveGitHubAsset.digest);
			if (githubDigest.kind === "invalid") {
				throw new UpdateVerificationError(
					"invalid-digest",
					t("GitHub 资产摘要格式无效。", "The GitHub asset digest is invalid."),
				);
			}
			if (
				githubDigest.kind === "sha256" &&
				githubDigest.sha256 !== expectedAsset.sha256
			) {
				throw new UpdateVerificationError(
					"digest-mismatch",
					t(
						"GitHub 资产 SHA-256 与 pupa-release.json 不一致。",
						"The GitHub asset SHA-256 differs from pupa-release.json.",
					),
				);
			}

			const downloadDir = mkdtempSync(join(tmpdir(), "pupa-update-download-"));
			try {
				const zipPath = join(downloadDir, expectedAsset.name);
				await downloadVerifiedArchive({
					asset: archiveGitHubAsset,
					destinationPath: zipPath,
					expectedAsset,
					tokenState,
					resolveToken,
					fetchImpl,
					signal: abort.signal,
					userAgent,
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
				return { kind: "ready", version: candidateVersion };
			} finally {
				rmSync(downloadDir, { recursive: true, force: true });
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
					: t(
							"检查更新时发生未知错误。",
							"An unknown error occurred while checking for updates.",
						);
			const safeMessage = redactSecrets(rawMessage, tokenState.token);
			log.error("desktop.update_failed", {
				error: {
					name: error instanceof Error ? error.name : "Error",
					message: safeMessage,
				},
			});
			transition({ kind: "error", message: safeMessage });
			return { kind: "error", message: safeMessage };
		} finally {
			if (activeAbort === abort) activeAbort = undefined;
		}
	};

	const check = (): Promise<CheckOutcome> => {
		if (stopped) {
			return Promise.resolve({
				kind: "error",
				message: t("应用正在退出。", "Pupa is quitting."),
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
