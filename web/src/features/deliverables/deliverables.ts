import type { RoomState } from "@pupa/contract/room.ts";
import {
	type ArtifactSource,
	cleanArtifactName,
	type NonFileArtifactSource,
} from "@pupa/contract/workspaces.ts";
import { formatBytes } from "../../format.ts";
import { t } from "../../i18n.ts";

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

export function editionCaption(edition: number, draft: boolean, count: number) {
	const title = draft
		? t(`第 ${edition} 版草稿`, `Edition ${edition} draft`)
		: t(`第 ${edition} 版`, `Edition ${edition}`);
	return t(
		`${title} · ${count} 项交付物`,
		`${title} · ${count} ${count === 1 ? "deliverable" : "deliverables"}`,
	);
}

export function draftSummary(state: RoomState, edited: string | null) {
	const request = state.deliveryReview;
	return (
		edited ??
		(request.kind === "review" ? request.summary : undefined) ??
		defaultEditionSummary(state.context.focus)
	);
}

export function defaultEditionSummary(focus: string): string {
	const trimmed = focus.trim();
	if (trimmed.length <= 400) return trimmed;
	let out = "";
	for (const ch of trimmed) {
		if (out.length + ch.length > 400) break;
		out += ch;
	}
	return out.trim();
}

const kindLabels: Record<DeliverableKind, string> = {
	get file() {
		return t("文件", "File");
	},
	get "code-ref"() {
		return t("代码", "Code");
	},
	get check() {
		return t("验证", "Check");
	},
	get link() {
		return t("链接", "Link");
	},
	get decision() {
		return t("结论", "Decision");
	},
};

const formLabels: Record<NonFileKind, string> = {
	get "code-ref"() {
		return t("代码 PR", "PR or commit");
	},
	get check() {
		return t("验证记录", "Check result");
	},
	get link() {
		return t("外部链接", "External link");
	},
	get decision() {
		return t("决策结论", "Decision");
	},
};

const providerLabels: Record<CodeProvider, string> = {
	github: "GitHub",
	gitlab: "GitLab",
	git: "Git",
};

const categoryLabels: Record<LinkCategory, string> = {
	get deploy() {
		return t("部署", "Deployment");
	},
	get design() {
		return t("设计", "Design");
	},
	get doc() {
		return t("文档", "Document");
	},
	get issue() {
		return t("工单", "Issue");
	},
	get release() {
		return t("发布", "Release");
	},
	get other() {
		return t("外部链接", "External link");
	},
};

export function deliverableKindLabel(kind: DeliverableKind): string {
	return kindLabels[kind];
}

export function deliverableFormLabel(kind: NonFileKind): string {
	return formLabels[kind];
}

export function codeProviderLabel(provider: CodeProvider): string {
	return providerLabels[provider];
}

export function linkCategoryLabel(category: LinkCategory): string {
	return categoryLabels[category];
}

export function safeHttpUrl(raw: string | undefined): string | undefined {
	const trimmed = raw?.trim();
	if (
		trimmed === undefined ||
		trimmed === "" ||
		trimmed.length > 500 ||
		!/^https?:\/\//i.test(trimmed)
	) {
		return undefined;
	}
	const parsed = URL.parse(trimmed);
	return parsed !== null &&
		(parsed.protocol === "http:" || parsed.protocol === "https:")
		? trimmed
		: undefined;
}

export function externalUrlOf(source: ArtifactSource): string | undefined {
	return source.kind === "code-ref" || source.kind === "link"
		? safeHttpUrl(source.url)
		: undefined;
}

export function hostOfUrl(raw: string): string {
	return URL.parse(raw)?.host ?? raw;
}

export function formatDiffStat(
	diffStat: NonNullable<
		Extract<ArtifactSource, { kind: "code-ref" }>["diffStat"]
	>,
): string {
	return t(
		`${diffStat.files} 文件 · +${diffStat.additions} -${diffStat.deletions}`,
		`${diffStat.files} ${diffStat.files === 1 ? "file" : "files"} · +${diffStat.additions} -${diffStat.deletions}`,
	);
}

export function artifactMetaLine(source: ArtifactSource): string {
	switch (source.kind) {
		case "file":
			return formatBytes(source.bytes);
		case "code-ref": {
			const parts = [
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
			return `${source.status === "passed" ? t("通过", "Passed") : t("失败", "Failed")} · ${source.command}`;
		case "link":
			return `${categoryLabels[source.category]} · ${hostOfUrl(source.url)}`;
		case "decision":
			return formLabels.decision;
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
	const h = host.toLowerCase();
	const p = pathname.toLowerCase();
	if (
		(h === "github.com" && /\/issues\/\d+/.test(p)) ||
		h.includes("linear.app") ||
		h.includes("jira")
	) {
		return "issue";
	}
	if (h === "github.com" && p.includes("/releases")) {
		return "release";
	}
	if (h.includes("figma.com")) {
		return "design";
	}
	if (
		h.startsWith("docs.") ||
		h.includes("notion.so") ||
		h.includes("notion.site") ||
		h.includes("confluence")
	) {
		return "doc";
	}
	if (
		h.includes("vercel.app") ||
		h.includes("netlify.app") ||
		h.startsWith("staging.") ||
		h.startsWith("preview.")
	) {
		return "deploy";
	}
	return "other";
}

function urlHash8(value: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < value.length; i += 1) {
		h ^= value.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return (h >>> 0).toString(16).padStart(8, "0");
}

export function linkLineageKey(rawUrl: string): string {
	const parsed = URL.parse(rawUrl);
	if (parsed === null) {
		return buildDeliverableLineageKey("link", rawUrl);
	}
	const host = slugSegment(parsed.hostname, "host");
	const pathPart = parsed.pathname
		.split("/")
		.map((seg) => slugSegment(seg, ""))
		.filter((seg) => seg !== "")
		.join("/")
		.slice(0, 80)
		.replace(/\/+$/, "");
	const canonical = `${parsed.origin.toLowerCase()}${parsed.pathname.replace(/\/+$/, "")}${parsed.search}${parsed.hash}`;
	const tag = urlHash8(canonical);
	return cleanArtifactName(
		pathPart === "" ? `link/${host}/${tag}` : `link/${host}/${pathPart}/${tag}`,
	);
}

export function codeRefLineageKey(
	provider: CodeProvider,
	repo: string,
	ref: string,
): string {
	const repoPath = repo
		.split("/")
		.map((seg) => slugSegment(seg, ""))
		.filter((seg) => seg !== "")
		.join("/")
		.slice(0, 72)
		.replace(/\/+$/, "");
	return cleanArtifactName(
		`code/${provider}/${repoPath || "repo"}/${slugSegment(ref, "ref")}`,
	);
}

function detectedPr(
	provider: CodeProvider,
	repo: string,
	num: number,
	url: string,
	prefix: "pr" | "mr",
): DetectedCodeRef {
	const ref = `${prefix}-${num}`;
	return {
		kind: "code-ref",
		provider,
		repo,
		ref,
		prNumber: num,
		url,
		suggestedName: cleanArtifactName(
			`${prefix === "pr" ? "PR #" : "MR !"}${num} · ${repo}`,
		),
		suggestedLineageKey: codeRefLineageKey(provider, repo, ref),
	};
}

function detectedCommit(
	provider: CodeProvider,
	repo: string,
	sha: string,
	url: string,
): DetectedCodeRef {
	const shortSha = sha.slice(0, 7);
	return {
		kind: "code-ref",
		provider,
		repo,
		ref: shortSha,
		commitSha: sha,
		url,
		suggestedName: cleanArtifactName(`Commit ${shortSha} · ${repo}`),
		suggestedLineageKey: codeRefLineageKey(provider, repo, shortSha),
	};
}

export function detectDeliverableFromUrl(
	raw: string,
): DetectedDeliverable | undefined {
	const url = safeHttpUrl(raw);
	const parsed = url === undefined ? null : URL.parse(url);
	if (url === undefined || parsed === null) {
		return undefined;
	}
	const host = parsed.hostname.toLowerCase();
	const path = parsed.pathname.replace(/\/+$/, "");

	if (host === "github.com" || host === "www.github.com") {
		const pr = path.match(/^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/.*)?$/);
		const prNum = Number(pr?.[3]);
		if (pr?.[1] && pr[2] && Number.isInteger(prNum) && prNum > 0) {
			return detectedPr("github", `${pr[1]}/${pr[2]}`, prNum, url, "pr");
		}
		const commit = path.match(
			/^\/([^/]+)\/([^/]+)\/commit\/([0-9a-f]{7,40})(?:\/.*)?$/i,
		);
		if (commit?.[1] && commit[2] && commit[3]) {
			return detectedCommit(
				"github",
				`${commit[1]}/${commit[2]}`,
				commit[3].toLowerCase(),
				url,
			);
		}
	}

	if (host === "gitlab.com" || host.endsWith(".gitlab.com")) {
		const mr = path.match(/^\/(.+?)\/-\/merge_requests\/(\d+)(?:\/.*)?$/);
		const mrNum = Number(mr?.[2]);
		if (mr?.[1] && Number.isInteger(mrNum) && mrNum > 0) {
			return detectedPr("gitlab", mr[1], mrNum, url, "mr");
		}
		const commit = path.match(
			/^\/(.+?)\/-\/commit\/([0-9a-f]{7,40})(?:\/.*)?$/i,
		);
		if (commit?.[1] && commit[2]) {
			return detectedCommit("gitlab", commit[1], commit[2].toLowerCase(), url);
		}
	}

	const tail = path
		.split("/")
		.filter((segment) => segment !== "")
		.at(-1);
	return {
		kind: "link",
		url,
		category: guessLinkCategory(host, path),
		suggestedName: cleanArtifactName(tail ? `${host} · ${tail}` : host),
		suggestedLineageKey: linkLineageKey(url),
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
