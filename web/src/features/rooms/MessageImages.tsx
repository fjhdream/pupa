import type { DeliveryId } from "@pupa/contract/ids.ts";
import type { MessageImage } from "@pupa/contract/images.ts";
import {
	type KeyboardEvent,
	type MouseEvent,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { api } from "../../api.ts";
import { ChevronIcon, CrossIcon } from "../../icons.tsx";

const showImage = (dialog: HTMLDialogElement | null) => {
	dialog?.showModal();
};

const cycleTab = (event: KeyboardEvent<HTMLDialogElement>) => {
	if (event.key !== "Tab") return;
	const items = [
		...event.currentTarget.querySelectorAll<HTMLButtonElement>(
			"button:not([disabled])",
		),
	].filter((button) => button.tabIndex >= 0);
	if (items.length === 0) return;
	event.preventDefault();
	const index = items.indexOf(document.activeElement as HTMLButtonElement);
	const step = event.shiftKey ? -1 : 1;
	const next =
		index < 0
			? items[event.shiftKey ? items.length - 1 : 0]
			: items[(index + step + items.length) % items.length];
	next?.focus();
};

export const MessageImages = ({
	deliveryId,
	images,
}: {
	deliveryId: DeliveryId;
	images: readonly MessageImage[];
}) => {
	const titleId = useId();
	const thumbs = useRef<HTMLDivElement>(null);
	const [nearby, setNearby] = useState(false);
	const opener = useRef<HTMLButtonElement>(null);
	const [open, setOpen] = useState<number | null>(null);
	const current = open === null ? undefined : images[open];

	const afterClose = () => {
		setOpen(null);
		opener.current?.scrollIntoView({ block: "nearest" });
		opener.current?.focus({ preventScroll: true });
	};
	const closeImage = (event: MouseEvent<HTMLButtonElement>) => {
		event.currentTarget.closest("dialog")?.close();
		// The native close event may arrive after the same thumbnail is opened again.
		afterClose();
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
			<div className="msg-thumbs" ref={thumbs}>
				{images.map((image, index) => (
					<button
						key={image.id}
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
						<span className="thumb-name" title={image.name} aria-hidden="true">
							{image.name}
						</span>
					</button>
				))}
			</div>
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
							aria-label="关闭"
							title="关闭"
							onClick={closeImage}
						>
							<CrossIcon />
						</button>
						{images.length > 1 && (
							<>
								<button
									type="button"
									className="icon-button lightbox-prev"
									aria-label="上一张"
									title="上一张"
									onClick={() =>
										setOpen((open + images.length - 1) % images.length)
									}
								>
									<ChevronIcon className="point-back" />
								</button>
								<button
									type="button"
									className="icon-button lightbox-next"
									aria-label="下一张"
									title="下一张"
									onClick={() => setOpen((open + 1) % images.length)}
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
