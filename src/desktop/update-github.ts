import { execFile } from "node:child_process";
import { z } from "zod";
import { t } from "./language.ts";

export type UpdateFetch = (
	url: URL,
	init: {
		headers: Record<string, string>;
		redirect: "manual";
		signal: AbortSignal;
	},
) => Promise<Response>;

const defaultGhTimeoutMs = 3_000;
const maxRedirects = 5;

const githubTokenPattern =
	/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g;
const bearerPattern = /Bearer\s+\S+/gi;

export function redactSecrets(text: string, secret?: string): string {
	let scrubbed = text;
	if (secret !== undefined && secret !== "") {
		scrubbed = scrubbed.split(secret).join("[redacted]");
	}
	return scrubbed
		.replace(githubTokenPattern, "[redacted]")
		.replace(bearerPattern, "Bearer [redacted]");
}

export function resolveGitHubToken({
	env = process.env,
	ghCommand = "gh",
	timeoutMs = defaultGhTimeoutMs,
}: {
	env?: NodeJS.ProcessEnv;
	ghCommand?: string;
	timeoutMs?: number;
} = {}): Promise<string | undefined> {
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
}

const GitHubReleaseAsset = z.object({
	name: z.string().min(1),
	url: z.url({ protocol: /^https?$/ }),
	browser_download_url: z.url({ protocol: /^https?$/ }).optional(),
	size: z.number().int().nonnegative(),
	digest: z.string().nullable().optional(),
});
export type GitHubReleaseAsset = z.infer<typeof GitHubReleaseAsset>;

export const GitHubRelease = z.object({
	tag_name: z.string().min(1),
	draft: z.boolean().optional(),
	assets: z.array(GitHubReleaseAsset),
});

function redirectError(cause: string) {
	return new Error(t("更新服务器重定向异常。", "Unexpected update redirect."), {
		cause,
	});
}

function isRedirectStatus(status: number) {
	return (
		status === 301 ||
		status === 302 ||
		status === 303 ||
		status === 307 ||
		status === 308
	);
}

interface GitHubRequest {
	accept: string;
	range?: string;
	// A signed download address refuses a second credential.
	stripAuthOnRedirect: boolean;
	signal: AbortSignal;
}

async function fetchWithRedirects(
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
): Promise<Response> {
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
}

/**
 * Reads releases without a token first. A private repository answers 401 or 404,
 * and only then the person's token is looked up and used from there on.
 */
export function createGitHubClient({
	fetch: fetchImpl,
	resolveToken,
	userAgent,
}: {
	fetch: UpdateFetch;
	resolveToken: () => Promise<string | undefined>;
	userAgent: string;
}) {
	let resolved = false;
	let token: string | undefined;

	async function request(
		{ api, open }: { api: string; open: string },
		{ accept, range, stripAuthOnRedirect, signal }: GitHubRequest,
	): Promise<Response> {
		const headers: Record<string, string> = {
			accept,
			"user-agent": userAgent,
			"x-github-api-version": "2022-11-28",
			...(range === undefined ? {} : { range }),
		};
		const options = { signal, stripAuthOnRedirect, fetchImpl };

		if (token === undefined) {
			const response = await fetchWithRedirects(open, { headers, ...options });
			if (response.status !== 401 && response.status !== 404) return response;
			if (!resolved) {
				resolved = true;
				token = await resolveToken();
			}
			if (token === undefined) return response;
			await response.body?.cancel().catch(() => undefined);
		}
		return fetchWithRedirects(api, {
			headers: { ...headers, authorization: `Bearer ${token}` },
			...options,
		});
	}

	return {
		hasToken: () => token !== undefined,
		redact: (text: string) => redactSecrets(text, token),
		release: (url: string, signal: AbortSignal) =>
			request(
				{ api: url, open: url },
				{
					accept: "application/vnd.github+json",
					stripAuthOnRedirect: false,
					signal,
				},
			),
		download: (
			asset: GitHubReleaseAsset,
			signal: AbortSignal,
			range?: string,
		) =>
			request(
				{ api: asset.url, open: asset.browser_download_url ?? asset.url },
				{
					accept: "application/octet-stream",
					stripAuthOnRedirect: true,
					signal,
					range,
				},
			),
	};
}

export function describeHttpStatus(status: number, hadToken: boolean): string {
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
}
