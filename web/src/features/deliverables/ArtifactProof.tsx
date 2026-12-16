import type { Member } from "@pupa/contract/events.ts";
import type { ArtifactId, DeliveryId, MemberId } from "@pupa/contract/ids.ts";
import {
	latestEdition,
	type RoomArtifactRecord,
	type RoomState,
} from "@pupa/contract/room.ts";
import type { NonFileArtifactSource } from "@pupa/contract/workspaces.ts";
import {
	PureComponent,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import Markdown from "react-markdown";
import { api, errorText } from "../../api.ts";
import { formatBytes, fullTimestamp } from "../../format.ts";
import {
	ApproveIcon,
	ChevronIcon,
	CrossIcon,
	Spinner,
	VersionsIcon,
} from "../../icons.tsx";
import type { Review } from "../../review.ts";
import {
	AcceptButton,
	ArtifactKindIcon,
	CurrentFinal,
	Download,
	ExternalOpen,
} from "./ArtifactPanel.tsx";
import { loadProof, type Preview, proofMarkdown } from "./artifact-proof.ts";
import {
	codeProviderLabel,
	deliverableKindLabel,
	externalUrlOf,
	formatDiffStat,
	linkCategoryLabel,
	safeHttpUrl,
} from "./deliverables.ts";
import "./artifact-proof.css";

interface Props {
	deliveryId: DeliveryId;
	state: RoomState;
	memberById: ReadonlyMap<MemberId, Member>;
	canAccept: boolean;
	artifact: RoomArtifactRecord;
	latestCount?: number;
	review?: Review;
	onSelect: (artifact: RoomArtifactRecord) => void;
	onPreviewResult: (id: ArtifactId, unavailable: boolean) => void;
	onOpenColophon?: () => void;
	onReturnToColophon?: () => void;
	onClose: () => void;
	modal: boolean;
}

const date = new Intl.DateTimeFormat("zh-CN", {
	dateStyle: "medium",
	timeStyle: "short",
	hourCycle: "h23",
});

function original(text: string, reason: string) {
	return (
		<>
			<p className="proof-summary" role="status">
				{reason}，仅显示原文。
			</p>
			<pre>{text}</pre>
		</>
	);
}

// Pathologically nested Markdown can exhaust the parser's stack.
class ProofMarkdown extends PureComponent<{ text: string }> {
	override state = { failed: false };
	static getDerivedStateFromError() {
		return { failed: true };
	}
	override render() {
		return this.state.failed ? (
			original(this.props.text, "Markdown 排版失败")
		) : (
			<Markdown {...proofMarkdown}>{this.props.text}</Markdown>
		);
	}
}

type Proof = Preview | "failed";

function usePreview(url: string, artifact: RoomArtifactRecord) {
	const [result, setResult] = useState<{ url: string; body: Proof } | null>(
		null,
	);
	const isFile = artifact.source.kind === "file";
	const preview = isFile && result?.url === url ? result.body : null;
	const { name } = artifact;
	const bytes = artifact.source.kind === "file" ? artifact.source.bytes : 0;
	const mediaType =
		artifact.source.kind === "file" ? artifact.source.mediaType : "";
	useEffect(() => {
		if (!isFile || preview !== null) return;
		const controller = new AbortController();
		const { signal } = controller;
		function finish(body: Proof) {
			if (!signal.aborted) setResult({ url, body });
		}
		loadProof(url, name, mediaType, bytes, signal).then(finish, () =>
			finish("failed"),
		);
		return () => controller.abort();
	}, [isFile, url, name, mediaType, bytes, preview]);
	return { preview, retry: () => setResult(null) };
}

function DeliverableProofBody({ source }: { source: NonFileArtifactSource }) {
	switch (source.kind) {
		case "code-ref": {
			const url = safeHttpUrl(source.url);
			return (
				<div className="proof-content proof-deliverable">
					<dl className="proof-kv">
						<div>
							<dt>平台</dt>
							<dd>{codeProviderLabel(source.provider)}</dd>
						</div>
						<div>
							<dt>仓库</dt>
							<dd className="proof-mono">{source.repo}</dd>
						</div>
						<div>
							<dt>引用</dt>
							<dd className="proof-mono">{source.ref}</dd>
						</div>
						{source.prNumber !== undefined && (
							<div>
								<dt>PR</dt>
								<dd className="proof-mono">#{source.prNumber}</dd>
							</div>
						)}
						{source.commitSha !== undefined && (
							<div>
								<dt>提交</dt>
								<dd className="proof-mono">{source.commitSha}</dd>
							</div>
						)}
						{source.diffStat !== undefined && (
							<div>
								<dt>变更</dt>
								<dd className="proof-mono">
									{formatDiffStat(source.diffStat)}
								</dd>
							</div>
						)}
						{url !== undefined && (
							<div>
								<dt>链接</dt>
								<dd>
									<a
										className="proof-ext-link"
										href={url}
										target="_blank"
										rel="noopener noreferrer"
									>
										<bdi>{url}</bdi>
									</a>
								</dd>
							</div>
						)}
					</dl>
					{source.excerpt !== undefined && source.excerpt !== "" && (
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
							{source.status === "passed" ? "验证通过" : "验证失败"}
						</span>
					</div>
					<pre className="proof-command">{source.command}</pre>
					<p className="proof-check-summary">{source.summary}</p>
					{source.excerpt !== undefined && source.excerpt !== "" && (
						<pre className="proof-excerpt">{source.excerpt}</pre>
					)}
				</div>
			);
		case "link": {
			const url = safeHttpUrl(source.url);
			return (
				<div className="proof-content proof-deliverable">
					<dl className="proof-kv">
						<div>
							<dt>类别</dt>
							<dd>{linkCategoryLabel(source.category)}</dd>
						</div>
						<div>
							<dt>地址</dt>
							<dd>
								{url !== undefined ? (
									<a
										className="proof-ext-link"
										href={url}
										target="_blank"
										rel="noopener noreferrer"
									>
										<bdi>{url}</bdi>
									</a>
								) : (
									<bdi>{source.url}</bdi>
								)}
							</dd>
						</div>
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

function PreviewBody({ preview, retry }: ReturnType<typeof usePreview>) {
	if (preview === "failed") {
		return (
			<div className="proof-notice">
				<p role="status">预览加载失败，可重试或下载原文件。</p>
				<button
					className="button"
					type="button"
					onClick={(event) => {
						event.currentTarget.closest("section")?.focus();
						retry();
					}}
				>
					重新加载
				</button>
			</div>
		);
	}
	if (!preview || "message" in preview) {
		return (
			<p role="status" className="proof-notice">
				{preview?.message ?? "正在加载预览…"}
			</p>
		);
	}
	return (
		<div className="proof-content">
			{preview.format === "oversized" ? (
				original(preview.text, "Markdown 文件超过 32 KB")
			) : preview.format === "markdown" ? (
				<ProofMarkdown text={preview.text} />
			) : (
				<pre>{preview.text}</pre>
			)}
		</div>
	);
}

function Accept({
	deliveryId,
	artifact,
	state,
	latest,
	loading,
	unavailable,
}: Pick<Props, "deliveryId" | "artifact" | "state"> & {
	latest: RoomArtifactRecord;
	loading: boolean;
	unavailable: boolean;
}) {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	async function accept(
		artifactId: ArtifactId,
		expectedAcceptedArtifactId: ArtifactId | null,
	) {
		setError(null);
		setPending(true);
		const result = await api.acceptArtifact(deliveryId, artifactId, {
			expectedAcceptedArtifactId,
		});
		setPending(false);
		if (!result.ok) setError(errorText(result.error));
	}
	return (
		<>
			{error && (
				<span className="form-error" role="alert">
					{error}
				</span>
			)}
			<AcceptButton
				className="button button-primary"
				artifact={artifact}
				latest={latest}
				unavailable={unavailable}
				state={state}
				pending={pending}
				disabled={pending || loading}
				onAccept={accept}
			/>
		</>
	);
}

interface SingleFileFinalizeProps {
	readonly deliveryId: DeliveryId;
	readonly artifact: RoomArtifactRecord;
	readonly state: RoomState;
	readonly alreadyAccepted: boolean;
	readonly primary: boolean;
	readonly onFinalized?: () => void;
}

function SingleFileFinalizeButton({
	deliveryId,
	artifact,
	state,
	alreadyAccepted,
	primary,
	onFinalized,
}: SingleFileFinalizeProps) {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function finalize() {
		if (pending) {
			return;
		}
		setError(null);
		setPending(true);
		const existingAccepted = state.acceptedArtifacts.get(artifact.lineageKey);
		if (
			!alreadyAccepted &&
			artifact.source.kind === "file" &&
			existingAccepted === undefined
		) {
			const accepted = await api.acceptArtifact(deliveryId, artifact.id, {
				expectedAcceptedArtifactId: null,
			});
			if (!accepted.ok) {
				setPending(false);
				setError(errorText(accepted.error));
				return;
			}
		}
		const currentEdition = latestEdition(state);
		const finalized = await api.finalizeEdition(deliveryId, {
			summary: state.context.focus.trim(),
			artifactIds: [artifact.id],
			expectedEditionNumber: currentEdition?.number ?? 0,
			expectedLatestArtifactIds: [artifact.id],
		});
		setPending(false);
		if (!finalized.ok) {
			setError(errorText(finalized.error));
			return;
		}
		onFinalized?.();
	}

	return (
		<>
			{error !== null && (
				<span className="form-error" role="alert">
					{error}
				</span>
			)}
			<button
				type="button"
				className={primary ? "button button-primary" : "button"}
				disabled={pending}
				onClick={() => void finalize()}
			>
				{pending ? (
					<Spinner />
				) : alreadyAccepted ? (
					<ApproveIcon />
				) : (
					<VersionsIcon />
				)}
				{pending ? "定稿中…" : alreadyAccepted ? "定稿盖章" : "采纳并定稿"}
			</button>
		</>
	);
}

export function ArtifactProof({
	deliveryId,
	state,
	memberById,
	canAccept,
	artifact,
	latestCount = 0,
	review,
	onSelect,
	onPreviewResult,
	onOpenColophon,
	onReturnToColophon,
	onClose,
	modal,
}: Props) {
	const dialog = useRef<HTMLDialogElement>(null);
	const close = useRef<HTMLButtonElement>(null);

	useLayoutEffect(() => {
		const opener = document.activeElement;
		const element = modal ? dialog.current : null;
		if (element) {
			element.showModal();
		} else {
			close.current?.focus({ preventScroll: true });
		}
		return () => {
			element?.close();
			if (opener instanceof HTMLElement && opener.isConnected) {
				opener.focus({ preventScroll: true });
			}
		};
	}, [modal]);

	useEffect(() => {
		if (modal) return;
		function handleEscape(event: KeyboardEvent) {
			if (
				event.key !== "Escape" ||
				event.defaultPrevented ||
				event.isComposing ||
				event.keyCode === 229 ||
				document.querySelector(
					'dialog[open], :popover-open, .member-rail, .app[data-nav="open"]',
				)
			) {
				return;
			}
			event.preventDefault();
			onClose();
		}
		document.addEventListener("keydown", handleEscape);
		return () => document.removeEventListener("keydown", handleEscape);
	}, [modal, onClose]);

	const versions = [...state.artifacts.values()]
		.filter((item) => item.lineageKey === artifact.lineageKey)
		.sort((a, b) => b.version - a.version || b.seq - a.seq);
	const latest = versions[0] ?? artifact;
	function author(id: MemberId) {
		return memberById.get(id)?.displayName ?? "未知成员";
	}
	const accepted = state.acceptedArtifacts.get(artifact.lineageKey);
	const final = accepted?.artifactId === artifact.id;
	const current =
		accepted && !final ? state.artifacts.get(accepted.artifactId) : undefined;
	const isFile = artifact.source.kind === "file";
	const url = api.artifactUrl(deliveryId, artifact.id);
	const proof = usePreview(url, artifact);
	const { preview } = proof;
	const unavailable =
		isFile &&
		(preview === "failed" || (preview !== null && "message" in preview));
	useLayoutEffect(() => {
		if (isFile && preview !== null) onPreviewResult(artifact.id, unavailable);
	}, [isFile, preview, artifact.id, unavailable, onPreviewResult]);
	const externalUrl = externalUrlOf(artifact.source);
	const canSingleFileBridge =
		isFile &&
		canAccept &&
		review !== "final" &&
		latestCount === 1 &&
		artifact.id === latest.id &&
		!unavailable &&
		preview !== null;
	const outcome = useRef<HTMLSpanElement>(null);
	const previous = useRef({ id: artifact.id, final });
	useLayoutEffect(() => {
		if (
			final &&
			!previous.current.final &&
			previous.current.id === artifact.id &&
			(document.activeElement === document.body ||
				document.activeElement === dialog.current)
		) {
			outcome.current?.focus({ preventScroll: true });
		}
		previous.current = { id: artifact.id, final };
	}, [artifact.id, final]);
	const label = `文件预览 · ${artifact.name} v${artifact.version}`;
	const body = (
		<>
			<div className="proof-head">
				{onReturnToColophon && (
					<button
						type="button"
						className="link-button proof-back"
						onClick={onReturnToColophon}
					>
						返回印本
					</button>
				)}
				{versions.length > 1 ? (
					<VersionsIcon />
				) : (
					<ArtifactKindIcon source={artifact.source} />
				)}
				<strong title={artifact.name}>{artifact.name}</strong>
				{versions.length === 1 ? (
					<span className="artifact-version">v{artifact.version}</span>
				) : (
					<span className="proof-version">
						<span aria-hidden="true">v{artifact.version}</span>
						<ChevronIcon />
						<select
							aria-label="选择文件版本"
							value={artifact.id}
							onChange={(event) => {
								const next = versions.find(
									(item) => item.id === event.currentTarget.value,
								);
								if (next) onSelect(next);
							}}
						>
							{versions.map((item) => (
								<option key={item.id} value={item.id}>
									v{item.version} · {author(item.createdBy)} ·{" "}
									{date.format(new Date(item.publishedAt))}
									{accepted?.artifactId === item.id ? " · 终稿" : ""}
								</option>
							))}
						</select>
					</span>
				)}
				{latest.id !== artifact.id && current?.id !== latest.id && (
					<button
						type="button"
						className="link-button proof-latest"
						aria-label={`查看最新版 v${latest.version}`}
						onClick={() => {
							close.current?.focus();
							onSelect(latest);
						}}
					>
						最新 v{latest.version}
					</button>
				)}
				<button
					type="button"
					ref={close}
					className="icon-button"
					aria-label="关闭预览"
					onClick={onClose}
				>
					<CrossIcon />
				</button>
			</div>
			<section
				key={url}
				className="proof-scroll"
				aria-label="文件内容"
				// biome-ignore lint/a11y/noNoninteractiveTabindex: Enable keyboard scrolling in browsers that skip scroll containers.
				tabIndex={0}
			>
				<article className="proof-page">
					<div className="proof-meta">
						<bdi>{author(artifact.createdBy)} 发布</bdi>
						<time
							dateTime={artifact.publishedAt}
							title={fullTimestamp(artifact.publishedAt)}
						>
							{date.format(new Date(artifact.publishedAt))}
						</time>
					</div>
					{artifact.summary && (
						<p className="proof-summary">{artifact.summary}</p>
					)}
					{artifact.source.kind === "file" ? (
						<PreviewBody {...proof} />
					) : (
						<DeliverableProofBody source={artifact.source} />
					)}
					<div className="proof-foot">
						<span>
							v{artifact.version} ·{" "}
							{artifact.source.kind === "file"
								? formatBytes(artifact.source.bytes)
								: deliverableKindLabel(artifact.source.kind)}
						</span>
						{final && <span className="proof-stamp">终稿</span>}
					</div>
				</article>
			</section>
			<div className="proof-actions">
				{current && (
					<CurrentFinal
						artifact={current}
						latest={current.id === latest.id}
						onPreview={(item) => {
							close.current?.focus();
							onSelect(item);
						}}
					/>
				)}
				{artifact.source.kind === "file" ? (
					<>
						<Download
							deliveryId={deliveryId}
							artifact={artifact}
							compact={false}
						/>
						{final ? (
							<span
								role="status"
								tabIndex={-1}
								ref={outcome}
								title={fullTimestamp(accepted.acceptedAt)}
							>
								{author(accepted.acceptedBy)} 已采纳 v{artifact.version}
							</span>
						) : (
							canAccept && (
								<Accept
									key={artifact.id}
									latest={latest}
									loading={preview === null}
									unavailable={unavailable}
									state={state}
									deliveryId={deliveryId}
									artifact={artifact}
								/>
							)
						)}
						{canSingleFileBridge ? (
							<SingleFileFinalizeButton
								deliveryId={deliveryId}
								artifact={artifact}
								state={state}
								alreadyAccepted={final}
								primary={final}
								onFinalized={onOpenColophon}
							/>
						) : (
							onOpenColophon && (
								<button
									type="button"
									className="button"
									onClick={onOpenColophon}
								>
									<VersionsIcon />
									打开交付印本
								</button>
							)
						)}
					</>
				) : (
					<>
						{externalUrl !== undefined && (
							<ExternalOpen
								url={externalUrl}
								name={artifact.name}
								compact={false}
							/>
						)}
						{onOpenColophon && (
							<button
								type="button"
								className={
									canAccept && review !== "final"
										? "button button-primary"
										: "button"
								}
								onClick={onOpenColophon}
							>
								<VersionsIcon />
								打开交付印本
							</button>
						)}
					</>
				)}
			</div>
		</>
	);
	return modal ? (
		<dialog
			className="artifact-proof"
			aria-label={label}
			ref={dialog}
			onCancel={(event) => {
				if (event.target !== event.currentTarget) return;
				event.preventDefault();
				onClose();
			}}
		>
			{body}
		</dialog>
	) : (
		<aside className="artifact-proof" aria-label={label}>
			{body}
		</aside>
	);
}
