import type {
	AttachmentMediaType,
	MessageImage,
} from "@pupa/contract/images.ts";
import type { MouseEvent } from "react";
import { formatBytes } from "../../format.ts";
import { ImageIcon } from "../../icons.tsx";
import { modalityBadge } from "./attachments.ts";

export type DraftImage = {
	key: string;
	name: string;
	mediaType: AttachmentMediaType;
	bytes: number;
	url: string | null;
} & (
	| { status: "uploading"; file: File; abort: AbortController }
	| { status: "ready"; image: MessageImage; reused?: boolean }
	| { status: "failed"; file: File; reason: string | null }
);

const focusOnRetry = (event: MouseEvent<HTMLButtonElement>) => {
	event.currentTarget.parentElement
		?.querySelector<HTMLButtonElement>(".thumb-remove")
		?.focus();
};

const focusOnRemove = (
	event: MouseEvent<HTMLButtonElement>,
	onFocusEmpty?: () => void,
) => {
	const row = event.currentTarget.parentElement;
	const neighbor = row?.nextElementSibling ?? row?.previousElementSibling;
	const next = neighbor?.querySelector<HTMLButtonElement>("button");
	if (next) next.focus();
	else if (event.detail === 0) onFocusEmpty?.();
};

export const AttachTray = ({
	draft,
	sending,
	onRetry,
	onRemove,
	onFocusEmpty,
}: {
	draft: readonly DraftImage[];
	sending: boolean;
	onRetry: (item: Extract<DraftImage, { status: "failed" }>) => void;
	onRemove: (item: DraftImage) => void;
	onFocusEmpty?: () => void;
}) => {
	if (draft.length === 0) return null;
	return (
		<div className="attach-tray">
			{draft.map((item) =>
				item.url !== null ? (
					<div className="thumb-wrap" key={item.key}>
						<figure className="thumb" data-status={item.status}>
							<img src={item.url} alt={item.name} />
						</figure>
						<div className="thumb-status">
							<span className="thumb-name" title={item.name}>
								{item.name}
							</span>
							{item.status === "ready" && item.reused === true && (
								<span className="draft-reused-badge">引用</span>
							)}
							{item.status === "uploading" && (
								<span className="st" data-tone="busy">
									<ImageIcon />
									上传中
								</span>
							)}
							{item.status === "failed" && (
								<span
									className="st"
									data-tone="bad"
									role="alert"
									aria-label={`${item.name} 上传失败`}
								>
									上传失败
									{item.reason && `，${item.reason}`}
								</span>
							)}
						</div>
						{item.status === "failed" && (
							<button
								type="button"
								className="thumb-action thumb-retry"
								aria-label={`重试上传「${item.name}」`}
								disabled={sending}
								onClick={(event) => {
									focusOnRetry(event);
									onRetry(item);
								}}
							>
								重试
							</button>
						)}
						<button
							type="button"
							className="thumb-action thumb-remove"
							aria-label={`移除图片「${item.name}」`}
							disabled={sending}
							onClick={(event) => {
								focusOnRemove(event, onFocusEmpty);
								onRemove(item);
							}}
						>
							移除
						</button>
					</div>
				) : (
					<div className="draft-file" key={item.key} data-status={item.status}>
						<span className="file-badge">{modalityBadge(item.mediaType)}</span>
						<div className="draft-file-body">
							<span className="draft-file-name" title={item.name}>
								{item.name}
							</span>
							<span className="draft-file-meta">
								{item.status === "uploading" ? (
									<span className="st" data-tone="busy">
										上传中
									</span>
								) : item.status === "failed" ? (
									<span
										className="st"
										data-tone="bad"
										role="alert"
										aria-label={`${item.name} 上传失败`}
									>
										上传失败
										{item.reason && `，${item.reason}`}
									</span>
								) : (
									<>
										{item.reused === true && (
											<span className="draft-reused-badge">引用</span>
										)}
										{formatBytes(item.bytes)}
									</>
								)}
							</span>
						</div>
						{item.status === "failed" && (
							<button
								type="button"
								className="thumb-action thumb-retry"
								aria-label={`重试上传「${item.name}」`}
								disabled={sending}
								onClick={(event) => {
									focusOnRetry(event);
									onRetry(item);
								}}
							>
								重试
							</button>
						)}
						<button
							type="button"
							className="thumb-action thumb-remove"
							aria-label={`移除文件「${item.name}」`}
							disabled={sending}
							onClick={(event) => {
								focusOnRemove(event, onFocusEmpty);
								onRemove(item);
							}}
						>
							移除
						</button>
					</div>
				),
			)}
		</div>
	);
};
