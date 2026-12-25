import type { Member, Message } from "@pupa/contract/events.ts";
import type { DeliveryId, MemberId, RunId } from "@pupa/contract/ids.ts";
import { imagesOf, type MessageImage } from "@pupa/contract/images.ts";
import type { RoomArtifactRecord, RoomState } from "@pupa/contract/room.ts";
import { memo } from "react";
import { Avatar } from "../../Avatar.tsx";
import { t, useLocale } from "../../i18n.ts";
import { memberDisplayName } from "../../labels.ts";
import { Time } from "../../Time.tsx";
import { MessageImages } from "../attachments/index.ts";
import { MessageBody } from "./MessageBody.tsx";
import { useMessage } from "./message-pages.ts";

export const MessageRow = memo(
	({
		message: source,
		resultId,
		at,
		memberById,
		continued,
		deliveryId,
		artifacts,
		onPreview,
		onCiteAttachment,
	}: {
		message: Message;
		resultId?: RunId;
		at: string;
		memberById: ReadonlyMap<MemberId, Member>;
		continued: boolean;
		deliveryId?: DeliveryId;
		artifacts?: RoomState["artifacts"];
		onPreview?: (artifact: RoomArtifactRecord) => void;
		onCiteAttachment?: (image: MessageImage) => void;
	}) => {
		useLocale();
		const author = memberById.get(source.authorId);
		const { value: message, retry } = useMessage(source);
		if (!message)
			return (
				<article
					className="message"
					data-result={resultId}
					tabIndex={-1}
					data-author={author?.kind ?? "human"}
					data-continued={continued}
					data-loading={message === undefined ? true : undefined}
				>
					<div className="message-gutter">
						<Time at={at} />
					</div>
					<div className="message-main">
						{message === null ? (
							<button
								type="button"
								className="link-button"
								onClick={(event) => {
									event.currentTarget
										.closest("article")
										?.focus({ preventScroll: true });
									retry?.();
								}}
							>
								{t("消息加载失败，重试", "Retry loading message")}
							</button>
						) : (
							<span role="status">
								{t("正在加载消息…", "Loading message…")}
							</span>
						)}
					</div>
				</article>
			);
		const images = imagesOf(message);
		const mentioned = message.mentions.flatMap((id) => {
			const member = memberById.get(id);
			return member === undefined ? [] : [member];
		});
		return (
			<article
				className="message"
				data-result={resultId}
				tabIndex={-1}
				data-author={author?.kind ?? "human"}
				data-continued={continued}
			>
				<div className="message-gutter">
					{author === undefined ? <Time at={at} /> : <Avatar member={author} />}
				</div>
				<div className="message-main">
					<header className="message-header">
						<span className="author">
							{memberDisplayName(memberById, source.authorId)}
						</span>
						{author?.kind === "agent" && <span className="badge">Agent</span>}
						<Time at={at} />
					</header>
					{message.body !== "" && (
						<MessageBody
							body={message.body}
							mentioned={mentioned}
							typed={author?.kind !== "agent"}
						/>
					)}
					{deliveryId !== undefined && images.length > 0 && (
						<MessageImages
							deliveryId={deliveryId}
							images={images}
							artifacts={artifacts}
							onPreview={onPreview}
							onCiteAttachment={onCiteAttachment}
						/>
					)}
				</div>
			</article>
		);
	},
);
MessageRow.displayName = "MessageRow";
