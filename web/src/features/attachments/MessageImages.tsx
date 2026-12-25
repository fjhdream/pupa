import type { ArtifactId, DeliveryId, ImageId } from "@pupa/contract/ids.ts";
import { type MessageImage, modalityOf } from "@pupa/contract/images.ts";
import type { RoomArtifactRecord, RoomState } from "@pupa/contract/room.ts";
import {
	type KeyboardEvent,
	type MouseEvent,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { api, type ClientError, errorText } from "../../api.ts";
import { openModal } from "../../Dialog.tsx";
import { DownloadLink } from "../../DownloadLink.tsx";
import { formatBytes } from "../../format.ts";
import { t } from "../../i18n.ts";
import { ChevronIcon, CrossIcon } from "../../icons.tsx";
import { modalityBadge, partitionAttachments } from "./attachments.ts";

const showImage = (dialog: HTMLDialogElement | null) => {
	openModal(dialog);
};

const cycleTab = (event: KeyboardEvent<HTMLDialogElement>) => {
	if (event.key !== "Tab") return;
	const items = [
		...event.currentTarget.querySelectorAll<HTMLElement>(
			"button:not(:disabled), a[href]",
		),
	];
	const index = items.indexOf(document.activeElement as HTMLElement);
	event.preventDefault();
	// biome-ignore lint/style/noNonNullAssertion: the close button is always in this list
	items.at((index + (event.shiftKey ? -1 : 1)) % items.length)!.focus();
};

type PromoteState =
	| { kind: "busy" }
	| { kind: "done"; id: ArtifactId; version: number }
	| { kind: "error"; error: ClientError };

export function MessageImages({
	deliveryId,
	images,
	artifacts,
	onPreview,
	onCiteAttachment,
}: {
	deliveryId: DeliveryId;
	images: readonly MessageImage[];
	artifacts?: RoomState["artifacts"];
	onPreview?: (artifact: RoomArtifactRecord) => void;
	onCiteAttachment?: (image: MessageImage) => void;
}) {
	const titleId = useId();
	const thumbs = useRef<HTMLDivElement>(null);
	const [nearby, setNearby] = useState(false);
	const opener = useRef<HTMLButtonElement>(null);
	const [open, setOpen] = useState<number | null>(null);
	const [promoted, setPromoted] = useState<ReadonlyMap<ImageId, PromoteState>>(
		() => new Map(),
	);
	const { photos } = partitionAttachments(images);
	const [failed, setFailed] = useState<ReadonlySet<ImageId>>(new Set());
	function fail(id: ImageId) {
		return setFailed((prev) => new Set(prev).add(id));
	}
	function retry(id: ImageId) {
		return setFailed((prev) => {
			const next = new Set(prev);
			next.delete(id);
			return next;
		});
	}
	const current = open === null ? undefined : photos[open];

	const afterClose = () => {
		setOpen(null);
		opener.current?.focus({ preventScroll: true });
		opener.current?.scrollIntoView({ block: "nearest" });
	};
	const closeImage = (event: MouseEvent<HTMLElement>) => {
		event.currentTarget.closest("dialog")?.close();
		// The native close event may arrive after the same thumbnail is opened again.
		afterClose();
	};

	async function promote(
		item: MessageImage,
		expectedLatestSourceId: ArtifactId | null,
	) {
		setPromoted((prev) => {
			const next = new Map(prev);
			next.set(item.id, { kind: "busy" });
			return next;
		});
		const result = await api.promoteImage(deliveryId, item.id, {
			expectedLatestSourceId,
		});
		setPromoted((prev) => {
			const next = new Map(prev);
			next.set(
				item.id,
				result.ok
					? {
							kind: "done",
							id: result.value.artifact.id,
							version: result.value.artifact.version,
						}
					: { kind: "error", error: result.error },
			);
			return next;
		});
	}

	const renderAssetActions = (item: MessageImage, compact = false) => {
		const state = promoted.get(item.id);
		const busy = state?.kind === "busy";
		const record =
			(artifacts &&
				[...artifacts.values()].findLast(
					(artifact) => artifact.sourceImageId === item.id,
				)) ||
			(state?.kind === "done" ? artifacts?.get(state.id) : undefined);
		const latest = record ?? (state?.kind === "done" ? state : undefined);
		const version = latest?.version;
		return (
			<div className={compact ? "msg-thumb-actions" : "msg-file-actions"}>
				<button
					type="button"
					className="msg-file-btn"
					disabled={!onCiteAttachment}
					title={
						onCiteAttachment
							? t(`再次引用 ${item.name}`, `Reuse ${item.name}`)
							: t("发送完成后可再次引用", "Reuse after sending")
					}
					onClick={() => onCiteAttachment?.(item)}
				>
					{t("再次引用", "Reuse")}
				</button>
				{version !== undefined && (
					<button
						type="button"
						className="msg-file-btn"
						disabled={!record || !onPreview}
						title={t(
							`查看 ${item.name} v${version}`,
							`View ${item.name} v${version}`,
						)}
						onClick={() => record && onPreview?.(record)}
					>
						{t(`已收录 v${version}`, `Added v${version}`)}
					</button>
				)}
				<button
					type="button"
					className="msg-file-btn"
					title={
						version !== undefined
							? t(`再次发布 ${item.name}`, `Republish ${item.name}`)
							: t(
									`将 ${item.name} 收录为交付文件`,
									`Add ${item.name} to deliverables`,
								)
					}
					disabled={busy}
					onClick={() => void promote(item, latest?.id ?? null)}
				>
					{busy
						? t("收录中…", "Adding…")
						: version !== undefined
							? t("再发布一版", "Publish another version")
							: t("收录为交付文件", "Add to deliverables")}
				</button>
				{state?.kind === "error" && (
					<span className="msg-file-promote-err" role="alert">
						{errorText(state.error)}
					</span>
				)}
			</div>
		);
	};

	function recovery(item: MessageImage, modal = false) {
		return (
			<div className={modal ? "lightbox-failure" : "msg-thumb-actions"}>
				<span role="alert">{t("图片加载失败", "Image unavailable")}</span>
				<button
					type="button"
					className="button"
					onClick={(event) => {
						if (modal) {
							event.currentTarget
								.closest("dialog")
								?.querySelector<HTMLButtonElement>(".lightbox-close")
								?.focus();
						} else {
							event.currentTarget
								.closest(".msg-thumb-card")
								?.querySelector<HTMLButtonElement>(".msg-thumb")
								?.focus();
						}
						retry(item.id);
					}}
				>
					{t("重试", "Retry")}
				</button>
				<DownloadLink
					href={api.imageUrl(deliveryId, item.id)}
					name={item.name}
				/>
			</div>
		);
	}

	// Native lazy loading alone keeps previously viewed originals attached.
	useEffect(() => {
		if (!thumbs.current) return;
		const observer = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) setNearby(entry.isIntersecting);
			},
			{ scrollMargin: "128px" },
		);
		observer.observe(thumbs.current);
		return () => observer.disconnect();
	}, []);

	if (images.length === 0) return null;
	return (
		<>
			<div className={photos.length ? "msg-thumbs" : "msg-files"} ref={thumbs}>
				{images.map((item) => {
					const index = photos.indexOf(item);
					const image = photos[index];
					if (image) {
						return (
							<div key={image.id} className="msg-thumb-card">
								<button
									type="button"
									className="msg-thumb"
									aria-label={image.name}
									onClick={(event) => {
										opener.current = event.currentTarget;
										event.currentTarget.focus({ preventScroll: true });
										setOpen(index);
									}}
								>
									{nearby && !failed.has(image.id) && (
										<img
											src={api.imageUrl(deliveryId, image.id)}
											onError={() => fail(image.id)}
											alt={image.name}
											loading="lazy"
											decoding="async"
										/>
									)}
									<span
										className="thumb-name"
										title={image.name}
										aria-hidden="true"
									>
										{image.name}
									</span>
								</button>
								{failed.has(image.id) && recovery(image)}
								{renderAssetActions(image, true)}
							</div>
						);
					}
					const url = api.imageUrl(deliveryId, item.id);
					const modality = modalityOf(item.mediaType);
					if (modality === "audio" || modality === "video") {
						const meta = (
							<div className="msg-file-meta">
								<span className="file-badge">
									{modalityBadge(item.mediaType)}
								</span>
								<span className="msg-file-name" title={item.name}>
									{item.name}
								</span>
								<span className="msg-file-size">{formatBytes(item.bytes)}</span>
								<DownloadLink href={url} name={item.name} />
							</div>
						);
						return (
							<div key={item.id} className="msg-media-card">
								{modality === "audio" ? (
									<>
										{meta}
										<audio
											className="msg-audio"
											controls
											preload="metadata"
											src={url}
										>
											<track kind="captions" />
										</audio>
									</>
								) : (
									<>
										<video
											className="msg-video"
											controls
											preload="metadata"
											src={url}
										>
											<track kind="captions" />
										</video>
										{meta}
									</>
								)}
								{renderAssetActions(item)}
							</div>
						);
					}
					return (
						<div key={item.id} className="msg-file-card">
							<a
								className="msg-file-open"
								href={url}
								target="_blank"
								rel="noreferrer"
								aria-label={t(
									`打开 ${item.name}（新窗口）`,
									`Open ${item.name} in a new window`,
								)}
							>
								<span className="file-badge">
									{modalityBadge(item.mediaType)}
								</span>
								<span className="msg-file-info">
									<span className="msg-file-name" title={item.name}>
										{item.name}
									</span>
									<span className="msg-file-size">
										{formatBytes(item.bytes)}
									</span>
								</span>
							</a>
							<DownloadLink href={url} name={item.name} />
							{renderAssetActions(item)}
						</div>
					);
				})}
			</div>
			{current !== undefined && open !== null && (
				<dialog
					ref={showImage}
					className="lightbox"
					aria-labelledby={titleId}
					onClose={afterClose}
					onKeyDown={(event) => {
						if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
							event.preventDefault();
							if (
								event.target instanceof Element &&
								event.target.closest(".lightbox-failure")
							) {
								event.currentTarget
									.querySelector<HTMLButtonElement>(".lightbox-close")
									?.focus();
							}
							setOpen(
								(open + (event.key === "ArrowLeft" ? -1 : 1) + photos.length) %
									photos.length,
							);
						} else {
							cycleTab(event);
						}
					}}
				>
					<div className="lightbox-frame">
						{failed.has(current.id) ? (
							recovery(current, true)
						) : (
							<img
								key={current.id}
								src={api.imageUrl(deliveryId, current.id)}
								alt={current.name}
								onError={() => fail(current.id)}
							/>
						)}
						<p id={titleId} className="lightbox-cap" title={current.name}>
							{current.name}
						</p>
						<button
							type="button"
							className="icon-button lightbox-close"
							aria-label={t("关闭", "Close")}
							title={t("关闭", "Close")}
							onClick={closeImage}
						>
							<CrossIcon />
						</button>
						{photos.length > 1 && (
							<>
								<button
									type="button"
									className="icon-button lightbox-prev"
									aria-label={t("上一张", "Previous image")}
									title={t("上一张", "Previous image")}
									onClick={() =>
										setOpen((open + photos.length - 1) % photos.length)
									}
								>
									<ChevronIcon className="point-back" />
								</button>
								<button
									type="button"
									className="icon-button lightbox-next"
									aria-label={t("下一张", "Next image")}
									title={t("下一张", "Next image")}
									onClick={() => setOpen((open + 1) % photos.length)}
								>
									<ChevronIcon />
								</button>
							</>
						)}
					</div>
					<div
						className="lightbox-backdrop"
						aria-hidden="true"
						onClick={closeImage}
					/>
				</dialog>
			)}
		</>
	);
}
