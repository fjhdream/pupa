import type { Member } from "@pupa/contract/events.ts";
import type { ArtifactId, DeliveryId, MemberId } from "@pupa/contract/ids.ts";
import type { RoomArtifactRecord, RoomState } from "@pupa/contract/room.ts";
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
	ChevronIcon,
	CrossIcon,
	DocumentIcon,
	VersionsIcon,
} from "../../icons.tsx";
import { AcceptButton, CurrentFinal, Download } from "./ArtifactPanel.tsx";
import { loadProof, type Preview, proofMarkdown } from "./artifact-proof.ts";
import "./artifact-proof.css";

type Props = {
	deliveryId: DeliveryId;
	state: RoomState;
	memberById: ReadonlyMap<MemberId, Member>;
	canAccept: boolean;
	artifact: RoomArtifactRecord;
	onSelect: (artifact: RoomArtifactRecord) => void;
	onPreviewResult: (id: ArtifactId, unavailable: boolean) => void;
	onClose: () => void;
	modal: boolean;
};

const date = new Intl.DateTimeFormat("zh-CN", {
	dateStyle: "medium",
	timeStyle: "short",
	hourCycle: "h23",
});

const original = (text: string, reason: string) => (
	<>
		<p className="proof-summary" role="status">
			{reason}，仅显示原文。
		</p>
		<pre>{text}</pre>
	</>
);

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
	const preview = result?.url === url ? result.body : null;
	const {
		name,
		source: { bytes, mediaType },
	} = artifact;
	useEffect(() => {
		if (preview !== null) return;
		const controller = new AbortController();
		const { signal } = controller;
		const finish = (body: Proof) => {
			if (!signal.aborted) setResult({ url, body });
		};
		loadProof(url, name, mediaType, bytes, signal).then(finish, () =>
			finish("failed"),
		);
		return () => controller.abort();
	}, [url, name, mediaType, bytes, preview]);
	return { preview, retry: () => setResult(null) };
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

const Accept = ({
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
}) => {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const accept = async (
		artifactId: ArtifactId,
		expectedAcceptedArtifactId: ArtifactId | null,
	) => {
		setError(null);
		setPending(true);
		const result = await api.acceptArtifact(deliveryId, artifactId, {
			expectedAcceptedArtifactId,
		});
		setPending(false);
		if (!result.ok) setError(errorText(result.error));
	};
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
};

export const ArtifactProof = ({
	deliveryId,
	state,
	memberById,
	canAccept,
	artifact,
	onSelect,
	onPreviewResult,
	onClose,
	modal,
}: Props) => {
	const dialog = useRef<HTMLDialogElement>(null);
	const close = useRef<HTMLButtonElement>(null);

	useLayoutEffect(() => {
		const opener = document.activeElement;
		const element = modal ? dialog.current : null;
		if (element) element.showModal();
		else close.current?.focus({ preventScroll: true });
		return () => {
			element?.close();
			if (opener instanceof HTMLElement && opener.isConnected)
				opener.focus({ preventScroll: true });
		};
	}, [modal]);

	useEffect(() => {
		if (modal) return;
		const handleEscape = (event: KeyboardEvent) => {
			if (
				event.key !== "Escape" ||
				event.defaultPrevented ||
				event.isComposing ||
				event.keyCode === 229 ||
				document.querySelector(
					'dialog[open], :popover-open, .member-rail, .app[data-nav="open"]',
				)
			)
				return;
			event.preventDefault();
			onClose();
		};
		document.addEventListener("keydown", handleEscape);
		return () => document.removeEventListener("keydown", handleEscape);
	}, [modal, onClose]);

	const versions = [...state.artifacts.values()]
		.filter((item) => item.lineageKey === artifact.lineageKey)
		.sort((a, b) => b.version - a.version || b.seq - a.seq);
	const latest = versions[0] ?? artifact;
	const author = (id: MemberId) =>
		memberById.get(id)?.displayName ?? "未知成员";
	const accepted = state.acceptedArtifacts.get(artifact.lineageKey);
	const final = accepted?.artifactId === artifact.id;
	const current =
		accepted && !final ? state.artifacts.get(accepted.artifactId) : undefined;
	const url = api.artifactUrl(deliveryId, artifact.id);
	const proof = usePreview(url, artifact);
	const { preview } = proof;
	const unavailable =
		preview === "failed" || (preview !== null && "message" in preview);
	useLayoutEffect(() => {
		if (preview !== null) onPreviewResult(artifact.id, unavailable);
	}, [preview, artifact.id, unavailable, onPreviewResult]);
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
				{versions.length > 1 ? <VersionsIcon /> : <DocumentIcon />}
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
					<PreviewBody {...proof} />
					<div className="proof-foot">
						<span>
							v{artifact.version} · {formatBytes(artifact.source.bytes)}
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
				<Download deliveryId={deliveryId} artifact={artifact} compact={false} />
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
};
