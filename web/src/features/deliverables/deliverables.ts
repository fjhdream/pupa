import {
	type ArtifactSource,
	cleanArtifactName,
	HttpUrl,
	type NonFileArtifactSource,
} from "@pupa/contract/workspaces.ts";
import { formatBytes } from "../../format.ts";

export type DeliverableKind = ArtifactSource["kind"];
export type NonFileKind = NonFileArtifactSource["kind"];
export type CodeProvider = Extract<
	ArtifactSource,
	{ kind: "code-ref" }
>["provider"];
export type LinkCategory = Extract<
	ArtifactSource,
	{ kind: "link" }
>["category"];

export const nonFileKinds: readonly NonFileKind[] = [
	"code-ref",
	"check",
	"link",
	"decision",
];

export const linkCategories: readonly LinkCategory[] = [
	"deploy",
	"design",
	"doc",
	"issue",
	"release",
	"other",
];

export function deliverableKindLabel(kind: DeliverableKind): string {
	switch (kind) {
		case "file":
			return "文件";
		case "code-ref":
			return "代码";
		case "check":
			return "验证";
		case "link":
			return "链接";
		case "decision":
			return "结论";
		default: {
			const exhaustive: never = kind;
			return exhaustive;
		}
	}
}

export function deliverableFormLabel(kind: NonFileKind): string {
	switch (kind) {
		case "code-ref":
			return "代码 PR";
		case "check":
			return "验证记录";
		case "link":
			return "外部链接";
		case "decision":
			return "决策结论";
		default: {
			const exhaustive: never = kind;
			return exhaustive;
		}
	}
}

export function codeProviderLabel(provider: CodeProvider): string {
	switch (provider) {
		case "github":
			return "GitHub";
		case "gitlab":
			return "GitLab";
		case "git":
			return "Git";
		default: {
			const exhaustive: never = provider;
			return exhaustive;
		}
	}
}

export function linkCategoryLabel(category: LinkCategory): string {
	switch (category) {
		case "deploy":
			return "部署";
		case "design":
			return "设计";
		case "doc":
			return "文档";
		case "issue":
			return "工单";
		case "release":
			return "发布";
		case "other":
			return "外部链接";
		default: {
			const exhaustive: never = category;
			return exhaustive;
		}
	}
}

export function safeHttpUrl(raw: string | undefined): string | undefined {
	if (raw === undefined) {
		return undefined;
	}
	const parsed = HttpUrl.safeParse(raw);
	return parsed.success ? parsed.data : undefined;
}

export function externalUrlOf(source: ArtifactSource): string | undefined {
	if (source.kind === "code-ref") {
		return safeHttpUrl(source.url);
	}
	if (source.kind === "link") {
		return safeHttpUrl(source.url);
	}
	return undefined;
}

export function hostOfUrl(raw: string): string {
	try {
		return new URL(raw).host;
	} catch {
		return raw;
	}
}

export function formatDiffStat(
	diffStat: NonNullable<
		Extract<ArtifactSource, { kind: "code-ref" }>["diffStat"]
	>,
): string {
	return `${diffStat.files} 文件 · +${diffStat.additions} -${diffStat.deletions}`;
}

export function artifactMetaLine(source: ArtifactSource): string {
	switch (source.kind) {
		case "file":
			return formatBytes(source.bytes);
		case "code-ref": {
			const parts: string[] = [
				source.prNumber !== undefined
					? `${source.repo} #${source.prNumber}`
					: source.repo,
				source.ref,
			];
			if (source.commitSha !== undefined) {
				parts.push(source.commitSha.slice(0, 7));
			}
			if (source.diffStat !== undefined) {
				parts.push(formatDiffStat(source.diffStat));
			}
			return parts.join(" · ");
		}
		case "check":
			return `${source.status === "passed" ? "通过" : "失败"} · ${source.command}`;
		case "link":
			return `${linkCategoryLabel(source.category)} · ${hostOfUrl(source.url)}`;
		case "decision":
			return "决策结论";
		default: {
			const exhaustive: never = source;
			return exhaustive;
		}
	}
}

export function artifactSecondaryExcerpt(
	source: ArtifactSource,
	summary: string | undefined,
): string | undefined {
	if (summary !== undefined && summary !== "") {
		return summary;
	}
	if (source.kind === "check") {
		return source.summary;
	}
	if (source.kind === "decision") {
		return source.statement;
	}
	return undefined;
}

export interface DetectedCodeRef {
	readonly kind: "code-ref";
	readonly provider: CodeProvider;
	readonly repo: string;
	readonly ref: string;
	readonly prNumber?: number;
	readonly commitSha?: string;
	readonly url: string;
	readonly suggestedName: string;
	readonly suggestedLineageKey: string;
}

export interface DetectedLink {
	readonly kind: "link";
	readonly url: string;
	readonly category: LinkCategory;
	readonly suggestedName: string;
	readonly suggestedLineageKey: string;
}

export type DetectedDeliverable = DetectedCodeRef | DetectedLink;

function slugSegment(raw: string, fallback: string): string {
	const cleaned = raw
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[-_.]+|[-_.]+$/g, "")
		.slice(0, 64);
	return cleaned === "" ? fallback : cleaned;
}

function guessLinkCategory(host: string, pathname: string): LinkCategory {
	const lowerHost = host.toLowerCase();
	const lowerPath = pathname.toLowerCase();
	if (
		(lowerHost === "github.com" && /\/issues\/\d+/.test(lowerPath)) ||
		lowerHost.includes("linear.app") ||
		lowerHost.includes("jira")
	) {
		return "issue";
	}
	if (lowerHost === "github.com" && lowerPath.includes("/releases")) {
		return "release";
	}
	if (lowerHost.includes("figma.com")) {
		return "design";
	}
	if (
		lowerHost.startsWith("docs.") ||
		lowerHost.includes("notion.so") ||
		lowerHost.includes("notion.site") ||
		lowerHost.includes("confluence")
	) {
		return "doc";
	}
	if (
		lowerHost.includes("vercel.app") ||
		lowerHost.includes("netlify.app") ||
		lowerHost.startsWith("staging.") ||
		lowerHost.startsWith("preview.")
	) {
		return "deploy";
	}
	return "other";
}

function parseHttpUrl(
	raw: string,
): { readonly url: string; readonly parsed: URL } | undefined {
	const url = safeHttpUrl(raw);
	if (url === undefined) {
		return undefined;
	}
	const parsed = URL.parse(url);
	return parsed === null ? undefined : { url, parsed };
}

export function detectDeliverableFromUrl(
	raw: string,
): DetectedDeliverable | undefined {
	const valid = parseHttpUrl(raw);
	if (valid === undefined) {
		return undefined;
	}
	const { url, parsed } = valid;
	const host = parsed.hostname.toLowerCase();
	const path = parsed.pathname.replace(/\/+$/, "");

	if (host === "github.com" || host === "www.github.com") {
		const prMatch = path.match(/^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/.*)?$/);
		if (prMatch !== null) {
			const owner = prMatch[1] ?? "";
			const repoName = prMatch[2] ?? "";
			const num = Number(prMatch[3]);
			if (owner !== "" && repoName !== "" && Number.isInteger(num) && num > 0) {
				const repo = `${owner}/${repoName}`;
				return {
					kind: "code-ref",
					provider: "github",
					repo,
					ref: `pr-${num}`,
					prNumber: num,
					url,
					suggestedName: cleanArtifactName(`PR #${num} · ${repo}`),
					suggestedLineageKey: cleanArtifactName(`code/pr-${num}`),
				};
			}
		}
		const commitMatch = path.match(
			/^\/([^/]+)\/([^/]+)\/commit\/([0-9a-f]{7,40})(?:\/.*)?$/i,
		);
		if (commitMatch !== null) {
			const owner = commitMatch[1] ?? "";
			const repoName = commitMatch[2] ?? "";
			const sha = (commitMatch[3] ?? "").toLowerCase();
			if (owner !== "" && repoName !== "" && sha.length >= 7) {
				const repo = `${owner}/${repoName}`;
				const shortSha = sha.slice(0, 7);
				return {
					kind: "code-ref",
					provider: "github",
					repo,
					ref: shortSha,
					commitSha: sha,
					url,
					suggestedName: cleanArtifactName(`Commit ${shortSha} · ${repo}`),
					suggestedLineageKey: cleanArtifactName(`code/${shortSha}`),
				};
			}
		}
	}

	if (host === "gitlab.com" || host.endsWith(".gitlab.com")) {
		const mrMatch = path.match(/^\/(.+?)\/-\/merge_requests\/(\d+)(?:\/.*)?$/);
		if (mrMatch !== null) {
			const repo = mrMatch[1] ?? "";
			const num = Number(mrMatch[2]);
			if (repo !== "" && Number.isInteger(num) && num > 0) {
				return {
					kind: "code-ref",
					provider: "gitlab",
					repo,
					ref: `mr-${num}`,
					prNumber: num,
					url,
					suggestedName: cleanArtifactName(`MR !${num} · ${repo}`),
					suggestedLineageKey: cleanArtifactName(`code/mr-${num}`),
				};
			}
		}
		const commitMatch = path.match(
			/^\/(.+?)\/-\/commit\/([0-9a-f]{7,40})(?:\/.*)?$/i,
		);
		if (commitMatch !== null) {
			const repo = commitMatch[1] ?? "";
			const sha = (commitMatch[2] ?? "").toLowerCase();
			if (repo !== "" && sha.length >= 7) {
				const shortSha = sha.slice(0, 7);
				return {
					kind: "code-ref",
					provider: "gitlab",
					repo,
					ref: shortSha,
					commitSha: sha,
					url,
					suggestedName: cleanArtifactName(`Commit ${shortSha} · ${repo}`),
					suggestedLineageKey: cleanArtifactName(`code/${shortSha}`),
				};
			}
		}
	}

	const category = guessLinkCategory(host, path);
	const tail = path
		.split("/")
		.filter((segment) => segment !== "")
		.at(-1);
	const nameBase =
		tail !== undefined && tail !== "" ? `${host} · ${tail}` : host;
	const slug = slugSegment(tail ?? host, "item");
	return {
		kind: "link",
		url,
		category,
		suggestedName: cleanArtifactName(nameBase),
		suggestedLineageKey: cleanArtifactName(`link/${slug}`),
	};
}

export function buildDeliverableLineageKey(
	kind: NonFileKind,
	seed: string,
): string {
	const prefix = kind === "code-ref" ? "code" : kind;
	const cleaned = seed
		.trim()
		.replace(/[\r\n\0]/g, "")
		.replaceAll("\\", "/")
		.replaceAll("/", "-")
		.slice(0, 120);
	const safe =
		cleaned === "" || cleaned === "." || cleaned === ".." ? "item" : cleaned;
	return cleanArtifactName(`${prefix}/${safe}`);
}
