import type { DeliveryId } from "@pupa/contract/ids.ts";
import type { MessageImage } from "@pupa/contract/images.ts";
import { paths } from "@pupa/contract/web-api.ts";
import { useEffect, useId, useRef, useState } from "react";
import { ChevronIcon, CrossIcon } from "../../icons.tsx";

export const MessageImages = ({
	deliveryId,
	images,
}: {
	deliveryId: DeliveryId;
	images: readonly MessageImage[];
}) => {
	const titleId = useId();
	const close = useRef<HTMLButtonElement>(null);
	const [open, setOpen] = useState<number | null>(null);
	const current = open === null ? undefined : images[open];

	useEffect(() => {
		if (open === null) return;
		close.current?.focus();
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") setOpen(null);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [open]);

	if (images.length === 0) return null;
	return (
		<>
			<div className="msg-thumbs">
				{images.map((image, index) => (
					<button
						key={image.id}
						type="button"
						className="msg-thumb"
						onClick={() => setOpen(index)}
					>
						<img src={paths.image(deliveryId, image.id)} alt={image.name} />
					</button>
				))}
			</div>
			{current !== undefined && open !== null && (
				<div
					className="lightbox"
					role="dialog"
					aria-modal="true"
					aria-labelledby={titleId}
				>
					<button
						type="button"
						className="lightbox-backdrop"
						aria-label="关闭"
						onClick={() => setOpen(null)}
					/>
					<div className="lightbox-frame">
						<img src={paths.image(deliveryId, current.id)} alt={current.name} />
						<p id={titleId} className="lightbox-cap">
							{current.name}
						</p>
						<button
							ref={close}
							type="button"
							className="icon-button lightbox-close"
							aria-label="关闭"
							title="关闭"
							onClick={() => setOpen(null)}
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
				</div>
			)}
		</>
	);
};
