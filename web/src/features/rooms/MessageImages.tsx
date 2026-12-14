import type { DeliveryId } from "@pupa/contract/ids.ts";
import type { MessageImage } from "@pupa/contract/images.ts";
import { type MouseEvent, useId, useState } from "react";
import { api } from "../../api.ts";
import { ChevronIcon, CrossIcon } from "../../icons.tsx";

const showImage = (dialog: HTMLDialogElement | null) => {
	dialog?.showModal();
};

const closeImage = (event: MouseEvent<HTMLButtonElement>) => {
	event.currentTarget.closest("dialog")?.close();
};

export const MessageImages = ({
	deliveryId,
	images,
}: {
	deliveryId: DeliveryId;
	images: readonly MessageImage[];
}) => {
	const titleId = useId();
	const [open, setOpen] = useState<number | null>(null);
	const current = open === null ? undefined : images[open];

	if (images.length === 0) return null;
	return (
		<>
			<div className="msg-thumbs">
				{images.map((image, index) => (
					<button
						key={image.id}
						type="button"
						className="msg-thumb"
						onClick={(event) => {
							event.currentTarget.focus({ preventScroll: true });
							setOpen(index);
						}}
					>
						<img src={api.imageUrl(deliveryId, image.id)} alt={image.name} />
					</button>
				))}
			</div>
			{current !== undefined && open !== null && (
				<dialog
					ref={showImage}
					className="lightbox"
					aria-labelledby={titleId}
					onClose={() => setOpen(null)}
				>
					<div className="lightbox-frame">
						<img
							src={api.imageUrl(deliveryId, current.id)}
							alt={current.name}
						/>
						<p id={titleId} className="lightbox-cap">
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
