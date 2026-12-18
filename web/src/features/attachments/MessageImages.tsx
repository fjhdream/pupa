import type { DeliveryId, ImageId } from "@pupa/contract/ids.ts";
import { type MessageImage, modalityOf } from "@pupa/contract/images.ts";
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
		...event.currentTarget.querySelectorAll<HTMLButtonElement>("button"),
	];
	const index = items.indexOf(document.activeElement as HTMLButtonElement);
	event.preventDefault();
	// biome-ignore lint/style/noNonNullAssertion: the close button is always in this list
	items.at((index + (event.shiftKey ? -1 : 1)) % items.length)!.focus();
};

type PromoteState =
	| { kind: "busy" }
	| { kind: "done"; version: number }
	| { kind: "error"; error: ClientError };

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
	const closeImage = (event: MouseEvent<HTMLElement>) => {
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
					: { kind: "error", error: result.error },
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
						title={t(`再次引用 ${item.name}`, `Reuse ${item.name}`)}
						onClick={() => onCiteAttachment(item)}
					>
						{t("再次引用", "Reuse")}
					</button>
				)}
				<button
					type="button"
					className="msg-file-btn"
					title={t(
						`将 ${item.name} 收录为交付文件`,
						`Add ${item.name} to deliverables`,
					)}
					disabled={busy}
					onClick={() => void promote(item)}
				>
					{busy
						? t("收录中…", "Adding…")
						: state?.kind === "done"
							? t(`已收录 v${state.version}`, `Added v${state.version}`)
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
						if (modality === "audio" || modality === "video") {
							const meta = (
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
			)}
			{current !== undefined && open !== null && (
				<dialog
					ref={showImage}
					className="lightbox"
					aria-labelledby={titleId}
					onClose={afterClose}
					onKeyDown={cycleTab}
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
};
