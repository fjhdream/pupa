import type { NonFileArtifactSource } from "@pupa/contract/workspaces.ts";
import type { ReactNode } from "react";
import { t } from "../../i18n.ts";
import {
	codeProviderLabel,
	formatDiffStat,
	linkCategoryLabel,
	safeHttpUrl,
} from "./deliverables.ts";

function ProofExtLink({ url }: { url: string }) {
	return (
		<a
			className="proof-ext-link"
			href={url}
			target="_blank"
			rel="noopener noreferrer"
		>
			<bdi>{url}</bdi>
		</a>
	);
}

function KvRow({
	label,
	mono,
	children,
}: {
	label: string;
	mono?: boolean;
	children: ReactNode;
}) {
	return (
		<div>
			<dt>{label}</dt>
			<dd className={mono ? "proof-mono" : undefined}>{children}</dd>
		</div>
	);
}

export function DeliverableProofBody({
	source,
}: {
	source: NonFileArtifactSource;
}) {
	switch (source.kind) {
		case "code-ref": {
			const url = safeHttpUrl(source.url);
			return (
				<div className="proof-content proof-deliverable">
					<dl className="proof-kv">
						<KvRow label={t("平台", "Platform")}>
							{codeProviderLabel(source.provider)}
						</KvRow>
						<KvRow label={t("仓库", "Repository")} mono>
							{source.repo}
						</KvRow>
						<KvRow label={t("引用", "Ref")} mono>
							{source.ref}
						</KvRow>
						{source.prNumber !== undefined && (
							<KvRow label="PR" mono>
								#{source.prNumber}
							</KvRow>
						)}
						{source.commitSha !== undefined && (
							<KvRow label={t("提交", "Commit")} mono>
								{source.commitSha}
							</KvRow>
						)}
						{source.diffStat !== undefined && (
							<KvRow label={t("变更", "Changes")} mono>
								{formatDiffStat(source.diffStat)}
							</KvRow>
						)}
						{url !== undefined && (
							<KvRow label={t("链接", "Link")}>
								<ProofExtLink url={url} />
							</KvRow>
						)}
					</dl>
					{source.excerpt && (
						<pre className="proof-excerpt">{source.excerpt}</pre>
					)}
				</div>
			);
		}
		case "check":
			return (
				<div className="proof-content proof-deliverable">
					<div className="proof-check-head">
						<span
							className={
								source.status === "passed"
									? "badge badge-accepted"
									: "badge badge-kind-failed"
							}
						>
							{source.status === "passed"
								? t("验证通过", "Check passed")
								: t("验证失败", "Check failed")}
						</span>
					</div>
					<pre className="proof-command">{source.command}</pre>
					<p className="proof-check-summary">{source.summary}</p>
					{source.excerpt && (
						<pre className="proof-excerpt">{source.excerpt}</pre>
					)}
				</div>
			);
		case "link": {
			const url = safeHttpUrl(source.url);
			return (
				<div className="proof-content proof-deliverable">
					<dl className="proof-kv">
						<KvRow label={t("类别", "Category")}>
							{linkCategoryLabel(source.category)}
						</KvRow>
						<KvRow label={t("地址", "URL")}>
							{url !== undefined ? (
								<ProofExtLink url={url} />
							) : (
								<bdi>{source.url}</bdi>
							)}
						</KvRow>
					</dl>
				</div>
			);
		}
		case "decision":
			return (
				<div className="proof-content proof-deliverable">
					<blockquote className="proof-decision">{source.statement}</blockquote>
				</div>
			);
		default: {
			const exhaustive: never = source;
			return exhaustive;
		}
	}
}
