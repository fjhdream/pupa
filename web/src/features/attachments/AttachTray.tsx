import type {
	AttachmentMediaType,
	MessageImage,
} from "@pupa/contract/images.ts";
import type { MouseEvent } from "react";
import { type ClientError, errorText } from "../../api.ts";
import { formatBytes } from "../../format.ts";
import { t } from "../../i18n.ts";
import { ImageIcon } from "../../icons.tsx";
import { modalityBadge } from "./attachments.ts";

export type DraftImage = {
	key: string;
	name: string;
	mediaType: AttachmentMediaType;
	bytes: number;
	url: string | null;
} & (
	| { status: "interrupted" }
	| { status: "uploading"; file: File; abort: AbortController }
	| { status: "ready"; image: MessageImage; reused?: boolean }
	| { status: "failed"; file: File; error: ClientError }
);

function canRetry(error: ClientError) {
	return (
		!error.httpStatus ||
		error.httpStatus >= 500 ||
		[408, 429].includes(error.httpStatus)
	);
}

function UploadFailure({ name, error }: { name: string; error: ClientError }) {
	const detail =
		(error.kind === "api" || error.kind === "unrecognized") && error.message
			? t(`，${error.message}`, `. ${errorText(error)}`)
			: "";
	return (
		<span
			className="st"
			data-tone="bad"
			role="alert"
			aria-label={t(`${name} 上传失败`, `Failed to upload ${name}`) + detail}
		>
			{t("上传失败", "Upload failed")}
			{detail}
			{!canRetry(error) &&
				t("，请移除后更换文件", ". Remove it and choose another file.")}
		</span>
	);
}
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
			{draft.map((item) => {
				const name =
					item.name ||
					(item.url === null ? t("附件", "Attachment") : t("图片", "Image"));
				return item.url !== null ? (
					<div className="thumb-wrap" key={item.key}>
						<figure className="thumb" data-status={item.status}>
							<img src={item.url} alt={name} />
						</figure>
						<div className="thumb-status">
							<span className="thumb-name" title={name}>
								{name}
							</span>
							{item.status === "ready" && item.reused === true && (
								<span className="draft-reused-badge">
									{t("引用", "Reused")}
								</span>
							)}
							{item.status === "uploading" && (
								<span className="st" data-tone="busy">
									<ImageIcon />
									{t("上传中", "Uploading")}
								</span>
							)}
							{item.status === "failed" && (
								<UploadFailure name={name} error={item.error} />
							)}
						</div>
						{item.status === "failed" && canRetry(item.error) && (
							<button
								type="button"
								className="thumb-action thumb-retry"
								aria-label={t(
									`重试上传「${name}」`,
									`Retry uploading “${name}”`,
								)}
								disabled={sending}
								onClick={(event) => {
									focusOnRetry(event);
									onRetry(item);
								}}
							>
								{t("重试", "Retry")}
							</button>
						)}
						<button
							type="button"
							className="thumb-action thumb-remove"
							aria-label={t(`移除图片「${name}」`, `Remove image “${name}”`)}
							disabled={sending}
							onClick={(event) => {
								focusOnRemove(event, onFocusEmpty);
								onRemove(item);
							}}
						>
							{t("移除", "Remove")}
						</button>
					</div>
				) : (
					<div className="draft-file" key={item.key} data-status={item.status}>
						<span className="file-badge">{modalityBadge(item.mediaType)}</span>
						<div className="draft-file-body">
							<span className="draft-file-name" title={name}>
								{name}
							</span>
							<span className="draft-file-meta">
								{item.status === "interrupted" ? (
									<span role="alert">
										{t(
											"上传未完成，请移除后重新添加",
											"Upload interrupted. Remove and reattach.",
										)}
									</span>
								) : item.status === "uploading" ? (
									<span className="st" data-tone="busy">
										{t("上传中", "Uploading")}
									</span>
								) : item.status === "failed" ? (
									<UploadFailure name={name} error={item.error} />
								) : (
									<>
										{item.reused === true && (
											<span className="draft-reused-badge">
												{t("引用", "Reused")}
											</span>
										)}
										{formatBytes(item.bytes)}
									</>
								)}
							</span>
						</div>
						{item.status === "failed" && canRetry(item.error) && (
							<button
								type="button"
								className="thumb-action thumb-retry"
								aria-label={t(
									`重试上传「${name}」`,
									`Retry uploading “${name}”`,
								)}
								disabled={sending}
								onClick={(event) => {
									focusOnRetry(event);
									onRetry(item);
								}}
							>
								{t("重试", "Retry")}
							</button>
						)}
						<button
							type="button"
							className="thumb-action thumb-remove"
							aria-label={t(`移除文件「${name}」`, `Remove file “${name}”`)}
							disabled={sending}
							onClick={(event) => {
								focusOnRemove(event, onFocusEmpty);
								onRemove(item);
							}}
						>
							{t("移除", "Remove")}
						</button>
					</div>
				);
			})}
		</div>
	);
};
