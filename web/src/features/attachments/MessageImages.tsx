import type { DeliveryId, ImageId } from "@pupa/contract/ids.ts";
import { type MessageImage, modalityOf } from "@pupa/contract/images.ts";
import { type MouseEvent, useEffect, useId, useRef, useState } from "react";
import { api, errorText } from "../../api.ts";
import { formatBytes } from "../../format.ts";
import { ChevronIcon, CrossIcon } from "../../icons.tsx";
import { modalityBadge, partitionAttachments } from "./attachments.ts";

const showImage = (dialog: HTMLDialogElement | null) => {
	dialog?.showModal();
};

type PromoteState =
	| { kind: "busy" }
	| { kind: "done"; version: number }
	| { kind: "error"; message: string };

export const MessageImages = ({
	deliveryId,
	images,
	onCiteAttachment,
}: {
	deliveryId: DeliveryId;
	images: readonly MessageImage[];
	onCiteAttachment?: (image: MessageImage) => void;
}) => {
	const titleId = useId();
	const thumbs = useRef<HTMLDivElement>(null);
	const [nearby, setNearby] = useState(false);
	const opener = useRef<HTMLButtonElement>(null);
	const [open, setOpen] = useState<number | null>(null);
	const [promoted, setPromoted] = useState<ReadonlyMap<ImageId, PromoteState>>(
		() => new Map(),
	);
	const { photos, files } = partitionAttachments(images);
	const current = open === null ? undefined : photos[open];

	const afterClose = () => {
		setOpen(null);
		opener.current?.scrollIntoView({ block: "nearest" });
	};
	const closeImage = (event: MouseEvent<HTMLButtonElement>) => {
		event.currentTarget.closest("dialog")?.close();
		// The native close event may arrive after the same thumbnail is opened again.
		afterClose();
	};

	const promote = async (item: MessageImage) => {
		setPromoted((prev) => {
			const next = new Map(prev);
			next.set(item.id, { kind: "busy" });
			return next;
		});
		const result = await api.promoteImage(deliveryId, item.id);
		setPromoted((prev) => {
			const next = new Map(prev);
			next.set(
				item.id,
				result.ok
					? { kind: "done", version: result.value.artifact.version }
					: { kind: "error", message: errorText(result.error) },
			);
			return next;
		});
	};

	const renderAssetActions = (item: MessageImage, compact = false) => {
		const state = promoted.get(item.id);
		const busy = state?.kind === "busy";
		return (
			<div className={compact ? "msg-thumb-actions" : "msg-file-actions"}>
				{onCiteAttachment !== undefined && (
					<button
						type="button"
						className="msg-file-btn"
						title={`再次引用 ${item.name}`}
						onClick={() => onCiteAttachment(item)}
					>
						再次引用
					</button>
				)}
				<button
					type="button"
					className="msg-file-btn"
					title={`将 ${item.name} 收录为交付文件`}
					disabled={busy}
					onClick={() => void promote(item)}
				>
					{busy
						? "收录中…"
						: state?.kind === "done"
							? `已收录 v${state.version}`
							: "收录为交付文件"}
				</button>
				{state?.kind === "error" && (
					<span className="msg-file-promote-err" role="alert">
						{state.message}
					</span>
				)}
			</div>
		);
	};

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
			{photos.length > 0 && (
				<div className="msg-thumbs" ref={thumbs}>
					{photos.map((image, index) => (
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
								{nearby && (
									<img
										src={api.imageUrl(deliveryId, image.id)}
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
							{renderAssetActions(image, true)}
						</div>
					))}
				</div>
			)}
			{files.length > 0 && (
				<div className="msg-files">
					{files.map((item) => {
						const url = api.imageUrl(deliveryId, item.id);
						const modality = modalityOf(item.mediaType);
						if (modality === "audio") {
							return (
								<div key={item.id} className="msg-media-card">
									<div className="msg-file-meta">
										<span className="file-badge">
											{modalityBadge(item.mediaType)}
										</span>
										<span className="msg-file-name" title={item.name}>
											{item.name}
										</span>
										<span className="msg-file-size">
											{formatBytes(item.bytes)}
										</span>
										<a
											className="msg-file-link"
											href={url}
											download={item.name}
										>
											下载
										</a>
									</div>
									<audio
										className="msg-audio"
										controls
										preload="metadata"
										src={url}
									>
										<track kind="captions" />
									</audio>
									{renderAssetActions(item)}
								</div>
							);
						}
						if (modality === "video") {
							return (
								<div key={item.id} className="msg-media-card">
									<video
										className="msg-video"
										controls
										preload="metadata"
										src={url}
									>
										<track kind="captions" />
									</video>
									<div className="msg-file-meta">
										<span className="file-badge">
											{modalityBadge(item.mediaType)}
										</span>
										<span className="msg-file-name" title={item.name}>
											{item.name}
										</span>
										<span className="msg-file-size">
											{formatBytes(item.bytes)}
										</span>
										<a
											className="msg-file-link"
											href={url}
											download={item.name}
										>
											下载
										</a>
									</div>
									{renderAssetActions(item)}
								</div>
							);
						}
						return (
							<div key={item.id} className="msg-file-card">
								<span className="file-badge">
									{modalityBadge(item.mediaType)}
								</span>
								<div className="msg-file-info">
									<span className="msg-file-name" title={item.name}>
										{item.name}
									</span>
									<span className="msg-file-size">
										{formatBytes(item.bytes)}
									</span>
									{renderAssetActions(item)}
								</div>
								<div className="msg-file-actions">
									<a
										className="msg-file-link"
										href={url}
										target="_blank"
										rel="noreferrer"
									>
										打开
									</a>
									<a className="msg-file-link" href={url} download={item.name}>
										下载
									</a>
								</div>
							</div>
						);
					})}
				</div>
			)}
			{current !== undefined && open !== null && (
				<dialog
					ref={showImage}
					className="lightbox"
					aria-labelledby={titleId}
					onClose={afterClose}
				>
					<div className="lightbox-frame">
						<img
							src={api.imageUrl(deliveryId, current.id)}
							alt={current.name}
						/>
						<p id={titleId} className="lightbox-cap" title={current.name}>
							{current.name}
						</p>
						<button
							type="button"
							className="icon-button lightbox-close"
							aria-label="关闭"
							title="关闭"
							onClick={closeImage}
						>
							<CrossIcon />
						</button>
						{photos.length > 1 && (
							<>
								<button
									type="button"
									className="icon-button lightbox-prev"
									aria-label="上一张"
									title="上一张"
									onClick={() =>
										setOpen((open + photos.length - 1) % photos.length)
									}
								>
									<ChevronIcon className="point-back" />
								</button>
								<button
									type="button"
									className="icon-button lightbox-next"
									aria-label="下一张"
									title="下一张"
									onClick={() => setOpen((open + 1) % photos.length)}
								>
									<ChevronIcon />
								</button>
							</>
						)}
					</div>
					<button
						type="button"
						tabIndex={-1}
						className="lightbox-backdrop"
						aria-hidden="true"
						aria-label="关闭"
						onClick={closeImage}
					/>
				</dialog>
			)}
		</>
	);
};
