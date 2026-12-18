import type { Member, Message } from "@pupa/contract/events.ts";
import type { DeliveryId, MemberId } from "@pupa/contract/ids.ts";
import { imagesOf, type MessageImage } from "@pupa/contract/images.ts";
import { memo } from "react";
import { Avatar } from "../../Avatar.tsx";
import { t, useLocale } from "../../i18n.ts";
import { Time } from "../../Time.tsx";
import { MessageImages } from "../attachments/index.ts";
import { MessageBody } from "./MessageBody.tsx";
import { useMessage } from "./message-pages.ts";

export const MessageRow = memo(
	({
		message: source,
		at,
		memberById,
		continued,
		deliveryId,
		onCiteAttachment,
	}: {
		message: Message;
		at: string;
		memberById: ReadonlyMap<MemberId, Member>;
		continued: boolean;
		deliveryId?: DeliveryId;
		onCiteAttachment?: (image: MessageImage) => void;
	}) => {
		useLocale();
		const author = memberById.get(source.authorId);
		const { value: message, retry } = useMessage(source);
		if (!message)
			return (
				<article
					className="message"
					data-author={author?.kind ?? "human"}
					data-continued={continued}
					data-loading={message === undefined ? true : undefined}
				>
					<div className="message-gutter">
						<Time at={at} />
					</div>
					<div className="message-main">
						{message === null ? (
							<button type="button" className="link-button" onClick={retry}>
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
				data-author={author?.kind ?? "human"}
				data-continued={continued}
			>
				<div className="message-gutter">
					{continued || author === undefined ? (
						<Time at={at} />
					) : (
						<Avatar member={author} />
					)}
				</div>
				<div className="message-main">
					{!continued && (
						<header className="message-header">
							<span className="author">
								{author?.displayName ?? t("未知成员", "Unknown member")}
							</span>
							{author?.kind === "agent" && <span className="badge">Agent</span>}
							<Time at={at} />
						</header>
					)}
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
							onCiteAttachment={onCiteAttachment}
						/>
					)}
				</div>
			</article>
		);
	},
);
MessageRow.displayName = "MessageRow";
